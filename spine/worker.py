"""This PC as a host for the Worker's job queue (docs/CLOUDFLARE-PLAN.md, "Jobs and routing").

    python -m spine.worker login <api-url> [--token <session>]   # sign in, write ~/.tachyon/worker.json
    python -m spine.worker run                                   # register, then poll until stopped
    python -m spine.worker once                                  # one poll (cron, tests)

On start the host registers with the clients whose assets/ folder it holds. It polls
GET /api/jobs/next every 60 s; a claimed job runs here (`python -m <argv>` from the job's
payload, checked against ARGV below, or the upload, spec, track and learn jobs) with a heartbeat every
60 s, then done or fail is reported. The `run` command never ends: once registered the PC swaps the session
token `login` saved for a token of its own (POST /api/hosts/token), which the dashboard's Sign
out does not end, and while the Worker refuses its sign-in it asks again every minute, so it is
back at work the moment the token counts again or `login` wrote a new one. The crontab's
`week auto` entry stays until the Worker's cron enqueues it (phase 4).

Around a job: the client's brand text and the slot's text files come down from D1 first (the
Worker's pages edit them there), the status file the local dashboard would have written before
spawning is written from the payload (prompt, notes, instructions, engine), and the text files
the job wrote go back up, so the Worker's pages and publisher read the new cut's caption and meta.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime
from pathlib import Path

from . import clients as C
from . import formats as F
from . import jobs as J
from . import learn as L
from . import manual as M
from . import pc as P
from . import plat
from . import remote as R
from . import revise as RV
from . import week as WK

ROOT = Path(__file__).resolve().parent.parent
POLL = 60
HEARTBEAT = 60
TAIL = 600               # characters of a failed job's output kept in its result
REPORT_TRIES = 3         # done/fail over a flaky network: a lost report would re-run the job
ID = re.compile(r"[^\w-]+")
# what a job of each kind may run: module, subcommand, then the job's client and slot (or the
# week for plan; nothing more for auto, the cron's daily `week auto`)
ARGV = {"plan": ("spine.week", "prepare"), "auto": ("spine.week", "auto"), "produce": ("spine.manual", "produce"),
        "revise": ("spine.revise", "run"), "formats": ("spine.formats", "make"), "caption": ("spine.caption", "write"),
        "cta": ("spine.caption", "cta")}
NO_SLOT = {"plan", "auto"}
PULL_WAIT = 5   # seconds between pull tries: a blip, not a minute
TOKEN_LEFT = 90 * 24 * 3600   # seconds: this PC's token is swapped for a new one with less life left (it is minted for 180 days)
TOLD = 3600     # seconds between the log's lines on a refused sign-in, and between asks for this PC's own token
MAKES_VIDEO = {"produce", "revise", "formats"}   # kinds after which the slot's video.mp4 is reported


def log_dir() -> Path:
    p = R.home() / "logs"
    p.mkdir(parents=True, exist_ok=True)
    return p


def say(msg: str) -> None:
    line = f"{datetime.now().isoformat(timespec='seconds')} {msg}"
    print(line, flush=True)
    with (log_dir() / "worker.log").open("a") as f:
        f.write(line + "\n")


def host_id(cfg: dict | None = None) -> str:
    return (cfg or {}).get("host") or (ID.sub("-", socket.gethostname().split(".")[0]).strip("-")[:64] or "pc")


def host_clients() -> list[str]:
    """The clients this PC can generate for: the folders under clients/ that hold assets/."""
    return [c for c in C.list_clients() if (C.client_dir(c) / "assets").is_dir()]


def caps() -> list[str]:
    return [cap for cap, tool in (("claude", "claude"), ("render", "ffmpeg")) if plat.which(tool)]


def register(cfg: dict) -> dict:
    """POST /api/hosts; {"clients": [...], "dropped": [...]} (dropped: folders here that this user is no member of)."""
    return R.call("POST", "/api/hosts", {"id": host_id(cfg), "name": socket.gethostname(), "clients": host_clients(), "caps": caps()}, cfg=cfg)


def claims(token: str) -> dict | None:
    """What a Worker token says of itself ({"sub", "exp" in ms, "ep", "k"}), read without checking
    it; None for anything else."""
    parts = token.split(".")
    if len(parts) != 3 or parts[0] != "v1":
        return None
    try:
        said = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
    except ValueError:
        return None
    return said if isinstance(said, dict) else None


def renew(cfg: dict, now: float | None = None) -> bool:
    """This PC's own token (POST /api/hosts/token, for a registered PC) in place of the session
    token `login` saved, or of its own one running out. A session token dies when its user signs
    out of the dashboard; the PC's does not. Kept in `cfg` and in worker.json. True when swapped."""
    said = claims(cfg.get("token") or "")
    if not said:
        return False
    if said.get("k") == "h" and float(said.get("exp") or 0) / 1000 - (time.time() if now is None else now) > TOKEN_LEFT:
        return False
    cfg["token"] = R.call("POST", "/api/hosts/token", {"host": host_id(cfg)}, cfg=cfg)["token"]
    R.keep_token(cfg["token"])
    return True


def login(api: str, token: str | None = None) -> Path:
    """Save the Worker's address and a session for this PC. The token comes from <api>/login
    (sign in with Google there, copy it) unless given."""
    api = api.rstrip("/")
    if not token:
        print(f"Open {api}/login in a browser, sign in, and paste the token here.")
        token = input("token: ").strip()
    cfg = {"api": api, "token": token, "host": host_id()}
    me = R.call("GET", "/me", cfg=cfg)
    p = R.save_config(cfg)
    print(f"signed in as {me['profile']['email']}; clients: {', '.join(me['clients']) or 'none'}; host id {cfg['host']}; saved {p}")
    return p


# ── jobs ──────────────────────────────────────────────────────────────────────

def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def media_of(client: str, slot: str | None, cfg: dict) -> dict | None:
    """The slot's video on this PC, for the `media` table: where the file is, its sha and size."""
    if not slot:
        return None
    p = C.client_dir(client) / "posts" / slot / "video.mp4"
    if not p.is_file():
        return None
    return {"host": host_id(cfg), "path": str(p), "sha": sha256(p), "size": p.stat().st_size}


def pull_slot(client: str, slot: str) -> list[str]:
    """posts/<slot>/'s text files as they are online (edited in the Worker's pages) before a job
    reads them. What came down."""
    from .db import RemoteDB
    sd = C.client_dir(client) / "posts" / slot
    sd.mkdir(parents=True, exist_ok=True)
    files = {name: text for name, text in RemoteDB(client).files(slot).items() if name in J.POST_FILES}   # never a path
    for name, text in files.items():
        (sd / name).write_text(text)
    return sorted(files)


def pull(client: str, slot: str | None, sleep=time.sleep) -> None:
    """The brand text and grants, then the slot's online edits, before the job reads or sends
    them. The network or the Worker down: tried again; refused (not a member, no such client):
    the job fails before it starts, stale text makes wrong films."""
    for i in range(REPORT_TRIES):
        try:
            C.pull(client)
            if slot:
                pull_slot(client, slot)
            return
        except (OSError, R.RemoteError) as e:
            passing = isinstance(e, OSError) or e.status >= 500
            if i == REPORT_TRIES - 1 or not passing:
                raise RuntimeError(f"could not pull {client}'s files: {e}") from e
            sleep(PULL_WAIT)


def push_changed(client: str, since: float) -> dict[str, list[str]]:
    """The text files newer than the job's start (`since`), slot by slot, sent up: a plan job
    makes many slots, a produce or revise rewrites its own. A host runs one job at a time, so a
    newer file is this job's, or one pulled in the same tick of the file clock and sent back
    unchanged. {slot: names}."""
    out = {}
    for sd in sorted((C.client_dir(client) / "posts").glob("*/")):
        names = tuple(n for n in J.POST_FILES if (sd / n).exists() and (sd / n).stat().st_mtime >= since)
        if names:
            out[sd.name] = sorted(J.push_files(client, sd.name, names))
    return out


def before(kind: str, client: str, slot: str | None, argv: list[str], payload: dict) -> None:
    """The status file the local dashboard writes before it spawns, from the job's payload (the
    Worker's pages enqueue instead). The same payload again after a failure is the Worker's retry."""
    if kind == "plan":
        WK.begin(client, argv[3], payload.get("instructions"), payload.get("engine"))
    elif kind == "produce":
        prompt = str(payload.get("prompt") or "").strip()
        st = RV.status(client, slot) or {}
        if payload.get("from_brief"):   # a week's video its plan job could not make: made from its brief, nothing moves
            sd = C.client_dir(client) / "posts" / slot
            if not (sd / "brief.md").exists():   # planned on another PC: brief.md stayed there, meta.json came down with the pull
                meta = json.loads((sd / "meta.json").read_text()) if (sd / "meta.json").exists() else {}
                if not meta.get("angle"):   # nothing to make it from: only a new plan can
                    raise ValueError("no brief: this video has no plan to make it from; prepare the week again")
                (sd / "brief.md").write_text(WK.brief_md(meta.get("title") or slot, meta.get("hook_formula") or "", meta["angle"]))
        elif not prompt:   # before stash moves the cut away for nothing
            raise ValueError("no prompt")
        elif not (st.get("state") == "failed" and st.get("kind") == "new" and st.get("notes") == prompt):
            M.stash(client, slot, prompt, str(payload.get("engine") or "html"))
        M.begin(client, slot)
    elif kind == "revise":
        notes = str(payload.get("notes") or "")
        st = RV.status(client, slot) or {}
        if st.get("state") == "failed" and st.get("notes") == notes:
            RV.begin_again(client, slot)
        else:
            RV.begin(client, slot, notes)
    elif kind == "formats" and argv[4:]:
        F.begin(client, slot, argv[4:])


def upload(client: str, slot: str, cfg: dict) -> dict:
    """PUT the slot's video.mp4 and cover.jpg to the Worker (R2), then its text files (the
    publisher reads caption, first comment and meta from D1). The keys and the file names."""
    sd = C.client_dir(client) / "posts" / slot
    out = {}
    for name, fname, ctype in (("video", "video.mp4", "video/mp4"), ("cover", "cover.jpg", "image/jpeg")):
        p = sd / fname
        if not p.is_file():
            if name == "video":
                raise FileNotFoundError(f"{p} is not here")
            continue
        headers = {"Content-Type": ctype, **({"X-Sha256": _sha(p)} if name == "video" else {})}
        out[name] = R.call("PUT", f"/api/media/{client}/{slot}/{name}", raw=p.read_bytes(), cfg=cfg,
                           headers=headers, timeout=600)["key"]
    out["files"] = sorted(J.push_files(client, slot))
    return out


OUT = ("PUBLISHING", "PUBLISHED", "MEASURING", "ANALYZED", "REMOVED", "MANUAL_HANDOFF")   # on Instagram, or going
MUSIC_MAX = 25 * 1024 * 1024   # the Worker's limit for one track (deploy/worker/src/index.ts)
SETTLE = 120   # seconds a video file must sit unchanged before it is sent (a render writes it in steps)
_shas: dict[str, tuple[float, int, str]] = {}   # path -> (mtime, size, sha): a cut is hashed once


def _sha(p: Path) -> str:
    st = p.stat()
    hit = _shas.get(str(p))
    if hit and hit[:2] == (st.st_mtime, st.st_size):
        return hit[2]
    _shas[str(p)] = (st.st_mtime, st.st_size, sha256(p))
    return _shas[str(p)][2]


_warned: set[tuple[str, str, str, int]] = set()   # a refusal is logged once, then retried quietly


def _put(client: str, slot: str, name: str, p: Path, cfg: dict, headers: dict) -> bool:
    try:
        R.call("PUT", f"/api/media/{client}/{slot}/{name}", raw=p.read_bytes(), cfg=cfg, headers=headers, timeout=600)
        _warned.difference_update({w for w in _warned if w[:3] == (client, slot, name)})
        return True
    except R.RemoteError as e:   # 409: publishing now, or changed under us; 507: R2 full; next round
        if e.status == 401 or (e.status >= 500 and e.status != 507):
            raise
        if (client, slot, name, e.status) not in _warned:
            _warned.add((client, slot, name, e.status))
            say(f"{client}/{slot}: {name} not sent ({e})")
        return False


def sync_videos(clients: list[str], cfg: dict, only: str | None = None) -> list[str]:
    """Every post, one read per client. An unpublished video whose cut on this PC is not the one
    in R2 (none there yet, or re-rendered since) is sent up with its cover. The Worker deletes the file it replaces, and the
    published one after it publishes: R2 holds one file per waiting video. A cover is kept for
    every post (the calendar's thumbnail): one this PC has and R2 does not goes up too.
    `only`: that post alone, sent at once (a job just wrote its cut, nothing is mid-render).
    "client/slot" sent."""
    from .db import RemoteDB
    sent, settle = [], 0 if only else SETTLE
    for client in clients:
        for row in RemoteDB(client).posts():
            if only and row["slot_id"] != only:
                continue
            slot = row["slot_id"]
            sd = C.client_dir(client) / "posts" / slot
            p, cover = sd / "video.mp4", sd / "cover.jpg"
            # every unpublished cut, so the online page plays it; a file touched in the last
            # SETTLE seconds may still be rendering: next round
            video = (row["state"] not in OUT and not row.get("ig_media_id") and p.is_file()
                     and time.time() - p.stat().st_mtime >= settle)
            if video and row.get("r2_key") and not row.get("r2_sha") and not only:
                video = False   # sent from a browser (no sha): that file is the cut, not this PC's (unless a job just re-cut it)
            if video:
                sha = _sha(p)
                video = not (row.get("r2_key") and row.get("r2_sha") == sha)
            if video:
                if not _put(client, slot, "video", p, cfg, {"Content-Type": "video/mp4", "X-Sha256": sha}):
                    continue
                sent.append(f"{client}/{slot}")
            st = sd / "video-story.mp4"   # the story cut: the page's Reel/Story switch, deleted at publish too
            if (row["state"] not in OUT and not row.get("ig_media_id") and st.is_file()
                    and time.time() - st.stat().st_mtime >= settle):
                ssha = _sha(st)
                if row.get("story_sha") != ssha and _put(client, slot, "story", st, cfg, {"Content-Type": "video/mp4", "X-Sha256": ssha}):
                    sent.append(f"{client}/{slot} story")
            # a new cut goes with its cover; otherwise only a missing one is sent: a cover changed on
            # its own (no new cut) stays as it is online
            if cover.is_file() and (video or not row.get("cover_key")):
                if _put(client, slot, "cover", cover, cfg, {"Content-Type": "image/jpeg"}) and not video:
                    sent.append(f"{client}/{slot} cover")
    return sent


FORMAT_KEEP = 30 * 24 * 3600   # seconds the Worker keeps a format file (deploy/worker/src/cron.ts FORMAT_KEEP_MS): an older one is not sent


def _formats_sent() -> Path:
    return R.home() / "formats-sent.json"


def sync_formats(clients: list[str], cfg: dict, only: str | None = None) -> list[str]:
    """A reel's other formats (spine/formats.py's video-<ratio>.mp4), for the video page's tabs and
    downloads: each one made from the current cut goes up once (~/.tachyon/formats-sent.json
    remembers what went), and one this PC sent whose reel was re-cut since, or whose file is gone,
    is taken down. A file older than FORMAT_KEEP stays here: the Worker has dropped it by then.
    `only`: that post alone, at once (its formats job just ended, nothing is mid-render).
    "client/slot ratio" sent."""
    try:
        state = json.loads(_formats_sent().read_text())
    except (OSError, ValueError):
        state = {}
    sent = state.setdefault(cfg["api"], {})   # per Worker, as the music library
    out, before, settle = [], json.dumps(sent, sort_keys=True), 0 if only else SETTLE
    try:
        for client in clients:
            posts = C.client_dir(client) / "posts"
            if not posts.is_dir():   # the folder is not there now (a disk not mounted): nothing is known gone
                continue
            dirs = [posts / only] if only else sorted(posts.iterdir())
            have = {f"{client}/{sd.name}/{r}": F.path(client, sd.name, r) for sd in dirs if sd.is_dir() for r in F.ready(client, sd.name)}
            for key, p in have.items():
                slot, ratio = key.split("/")[1:]
                age = time.time() - p.stat().st_mtime
                if age < settle or age > FORMAT_KEEP:
                    continue
                sha = _sha(p)
                if sent.get(key) in (sha, f"refused:{sha}"):
                    continue
                try:
                    R.call("PUT", f"/api/media/{client}/{slot}/video-{ratio}", raw=p.read_bytes(), cfg=cfg,
                           headers={"Content-Type": "video/mp4", "X-Sha256": sha}, timeout=600)
                except R.RemoteError as e:   # 507: R2 is near its cap, the reels come first; next round
                    if e.status == 401 or (e.status >= 500 and e.status != 507):
                        raise
                    if (client, slot, f"video-{ratio}", e.status) not in _warned:
                        _warned.add((client, slot, f"video-{ratio}", e.status))
                        say(f"{client}/{slot}: {F.LABEL[ratio]} not sent ({e})")
                    if e.status in (400, 404, 413):   # refused for what it is (no such post online, too big): not again until it changes
                        sent[key] = f"refused:{sha}"
                    continue
                sent[key] = sha
                out.append(f"{client}/{slot} {F.LABEL[ratio]}")
            for key in [k for k in sent if k.split("/")[0] == client and k not in have and (not only or k.split("/")[1] == only)]:
                slot, ratio = key.split("/")[1:]
                if not sent[key].startswith("refused:"):
                    try:
                        R.call("DELETE", f"/api/media/{client}/{slot}/video-{ratio}", cfg=cfg)
                    except R.RemoteError as e:
                        if e.status == 401 or e.status >= 500:
                            raise
                        if e.status != 404:   # 404: the post is gone online, and its formats with it
                            say(f"{client}/{slot}: {F.LABEL[ratio]} not taken down ({e})")
                            continue
                    say(f"{client}/{slot} {F.LABEL[ratio]}: taken down (not of the current cut)")
                del sent[key]
    finally:   # what went before an error is remembered: a 40 MB file is not sent twice
        if json.dumps(sent, sort_keys=True) != before:
            _formats_sent().parent.mkdir(parents=True, exist_ok=True)
            _formats_sent().write_text(json.dumps(state, indent=1))
    return out


def _music_sent() -> Path:
    return R.home() / "music-sent.json"


def sync_music(clients: list[str], cfg: dict) -> list[str]:
    """The music library as the Worker's music card lists it: tracks.json (the rows and the
    client's Instagram searches) and each track's mp3 for the preview, and the client's icon
    (the sidebar), sent when new or changed (~/.tachyon/music-sent.json remembers what went
    up). Names sent."""
    from urllib.parse import quote

    from . import tracks as T
    try:
        state = json.loads(_music_sent().read_text())
    except (OSError, ValueError):
        state = {}
    sent = state.setdefault(cfg["api"], {})   # per Worker: another Worker (or a wiped bucket) gets it all again
    out = []
    for client in clients:
        d = C.client_dir(client) / "assets" / "music"

        def sendable(t: dict) -> str | None:   # what the Worker takes (MUSIC_NAME, MUSIC_MAX): else no preview
            f = Path(t["path"]).name if t.get("path") and str(t["path"]).endswith(".mp3") else ""
            ok = re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.mp3", f) and (d / f).is_file() and (d / f).stat().st_size <= MUSIC_MAX
            return f if ok else None
        rows = [{k: t.get(k) for k in ("id", "title", "artist", "mood", "duration")} | {"file": sendable(t)}
                for t in T.list_tracks(client, source="file")]
        body = json.dumps({"tracks": rows, "ig_queries": T.ig_queries(client)}, ensure_ascii=False, sort_keys=True).encode()
        items = [(f"/api/music/{client}/tracks.json", "tracks.json", body, "application/json")]
        items += [(f"/api/music/{quote(client)}/{quote(r['file'])}", r["file"], d / r["file"], "audio/mpeg") for r in rows if r["file"]]
        icon = C.client_dir(client) / "assets" / "icon.png"   # the sidebar's avatar
        if icon.is_file():
            items.append((f"/api/avatar/{quote(client)}", "icon.png", icon, "image/png"))
        for url, name, src, ctype in items:
            data = src if isinstance(src, bytes) else None
            key = f"{client}/{name}"
            sha = hashlib.sha256(data).hexdigest() if data is not None else _sha(src)
            if sent.get(key) in (sha, f"refused:{sha}"):
                continue
            try:
                R.call("PUT", url, raw=data if data is not None else src.read_bytes(), cfg=cfg, headers={"Content-Type": ctype}, timeout=600)
            except R.RemoteError as e:
                if e.status == 401 or (e.status >= 500 and e.status != 507):
                    raise
                say(f"{key}: not sent ({e})")
                if e.status in (400, 413, 415):   # refused for what it is: not again until it changes; the rest next round
                    sent[key] = f"refused:{sha}"
                    out.append(f"{key} refused")
                continue
            sent[key] = sha
            out.append(key)
    if out:
        _music_sent().parent.mkdir(parents=True, exist_ok=True)
        _music_sent().write_text(json.dumps(state, indent=1))
    return out


def spec(client: str, slot: str, cfg: dict) -> dict:
    """Download the slot's video from the Worker and run spec_check on it (a browser upload no PC has seen)."""
    from .publisher import spec_check
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "video.mp4"
        p.write_bytes(R.call("GET", f"/api/media/{client}/{slot}/video", cfg=cfg, timeout=600, parse=False))
        return {"issues": spec_check.check_file(p)}


def _refused(job: dict, argv: list[str], why: str):
    """A job that never runs writes no status of its own: mark the one the dashboard set to
    "running" as failed, as a failed start does, then raise for the queue."""
    from . import formats, revise, week
    client, slot, kind = job["client"], job.get("slot_id"), job["kind"]
    if slot is not None and not re.fullmatch(r"[\w-]{1,64}", slot):   # it names a folder: never a path
        slot = None
    if not re.fullmatch(r"[\w-]{1,64}", str(client)):   # the Worker checks it too; nothing to mark then
        raise ValueError(why)
    try:
        if kind == "plan" and len(argv) > 3 and re.fullmatch(r"\d{4}-W\d{2}", argv[3]):
            week._status(client, argv[3], state="failed", error=why)
        elif kind in ("produce", "revise") and slot:
            revise._write_status(client, slot, state="failed", error=why, failed_at=revise.now())
        elif kind == "formats" and slot:
            formats._status(client, slot, state="failed", error=why)
        elif kind == "caption" and slot:   # the page shows "Writing…" while this marker exists
            (C.client_dir(client) / "posts" / slot / "caption.writing").unlink(missing_ok=True)
    except Exception as e:  # noqa: BLE001 — the queue still hears the refusal
        say(f"job {job['id']}: could not mark the refusal: {e}")
    raise ValueError(why)


def run_job(job: dict, cfg: dict, *, runner=subprocess.run, sleep=time.sleep) -> dict:
    """Run one claimed job; the result for `done`. Raises with the reason for `fail`."""
    payload = json.loads(job.get("payload") or "{}") if isinstance(job.get("payload"), str) else (job.get("payload") or {})
    client, slot = job["client"], job.get("slot_id")
    if job["kind"] == "spec":
        return spec(client, slot, cfg)   # reads only the file in R2: no text files needed
    if job["kind"] == "learn":   # a new client's industry study: its progress rides on the heartbeat
        return L.run(client, payload, lambda p: R.call("POST", f"/api/jobs/{job['id']}/heartbeat", {"host": host_id(cfg), "result": p}, cfg=cfg), cfg)
    if job["kind"] == "upload":
        pull(client, slot, sleep)   # the operator's online edits, so the files sent up are the newest
        return {"keys": upload(client, slot, cfg)}
    if job["kind"] == "track":   # a song picked online (Instagram's, or this PC's library): mix it in
        from . import tracks as T
        given = payload.get("track") or {}
        # a job queued before the library tab carries only audio_id: an Instagram song
        tid = str(given.get("id") or (T.IG_PREFIX + str(given["audio_id"]) if given.get("audio_id") else ""))
        song = T.ig_track(given) if tid.startswith(T.IG_PREFIX) else None
        if not song and not any(t["id"] == tid for t in T.list_tracks(client, source="file")):
            raise ValueError(f"no track {tid!r} in the library")
        pull(client, slot, sleep)
        if not (C.client_dir(client) / "posts" / slot / "video.mp4").is_file():
            raise FileNotFoundError(f"{slot}'s video is not on this PC")
        T.set_track(client, slot, tid, song)
        song = song or {"id": tid}
        files = sorted(J.push_files(client, slot, ("meta.json",)))
        # the new cut goes up now, so the page that waits on this job plays it when the job is done;
        # if it cannot, the loop's sync sends it later: the mix itself is done
        try:
            sync_videos([client], cfg, slot)
        except Exception as e:  # noqa: BLE001
            say(f"{client}/{slot}: the new cut not sent yet ({e})")
        return {"track": song["id"], "media": media_of(client, slot, cfg), "files": files}
    argv = payload.get("argv")
    if not isinstance(argv, list) or not all(isinstance(a, str) for a in argv):
        raise ValueError("the job has no argv")
    # a job runs the one command its kind allows, for its own client and slot: a member of one
    # client must not run work for another, nor the publisher
    want = ARGV.get(job["kind"])
    need = 3 if job["kind"] == "auto" else 4
    if not want or tuple(argv[:2]) != want or len(argv) < need or argv[2] != client:
        _refused(job, argv, f"refused: a {job['kind']} job for {client} cannot run {' '.join(argv)}")
    if job["kind"] not in NO_SLOT and argv[3] != slot:
        _refused(job, argv, f"refused: the job is for slot {slot}, the command for {argv[3]}")
    pull(client, slot, sleep)
    log = log_dir() / f"job-{job['id']}.log"
    log.touch()   # the job's start on the file clock (coarser than time.time()): what push_changed compares against
    since = log.stat().st_mtime   # before `before`: what it writes (the stashed meta) goes up too
    before(job["kind"], client, slot, argv, payload)
    with log.open("a") as out:
        r = runner([sys.executable, "-m", *argv], cwd=ROOT, stdout=out, stderr=subprocess.STDOUT)
    if r.returncode != 0:
        tail = log.read_text()[-TAIL:] if log.exists() else ""
        try:   # the edit stays on this PC: its text goes up too, or a re-run pulls the old text over it
            push_changed(client, since)
        except Exception as e:  # noqa: BLE001 — best effort: the job's own error is the one to report
            tail += f"\n(the edited files were not sent up: {e})"
        raise RuntimeError(f"exit {r.returncode}: {tail}")
    res = {"returncode": 0, "media": media_of(client, slot, cfg) if job["kind"] in MAKES_VIDEO else None,
           "files": push_changed(client, since)}
    if job["kind"] == "formats" and slot:
        # before the job reads done: the page stops asking then, and its tab and Download must be there
        try:
            for done in sync_formats([client], cfg, slot):
                say(f"{done}: sent up")
        except Exception as e:  # noqa: BLE001 — the loop's sync sends it later
            say(f"{client}/{slot}: the new formats not sent yet ({e})")
    if job["kind"] == "plan":   # the slots it could not make: the Worker shows each as a failed video with Re-run
        res["failed"] = (WK.status(client, argv[3]) or {}).get("failed") or []
    return res


def _beat(job_id: int, cfg: dict, stop: threading.Event) -> None:
    while not stop.wait(HEARTBEAT):
        try:
            R.call("POST", f"/api/jobs/{job_id}/heartbeat", {"host": host_id(cfg)}, cfg=cfg)
        except R.RemoteError as e:
            if e.status == 401:   # revoked: beating again cannot help; the report says so when the job ends
                say(f"job {job_id}: session revoked, heartbeats stopped")
                return
            say(f"job {job_id}: heartbeat failed: {e}")
        except Exception as e:  # noqa: BLE001 — a missed beat is not a reason to stop the job
            say(f"job {job_id}: heartbeat failed: {e}")


def once(cfg: dict, *, runner=subprocess.run, sleep=time.sleep) -> bool:
    """One poll. Runs the job it gets, reports it. True when a job ran."""
    job = R.call("GET", f"/api/jobs/next?host={host_id(cfg)}", cfg=cfg)
    if not job:
        return False
    say(f"job {job['id']}: {job['kind']} {job['client']} {job.get('slot_id') or ''}")
    stop = threading.Event()
    t = threading.Thread(target=_beat, args=(job["id"], cfg, stop), daemon=True)
    t.start()
    try:
        result = run_job(job, cfg, runner=runner, sleep=sleep)
        action, body = "done", result
    except Exception as e:  # noqa: BLE001 — the job failed; the queue hears why
        action, body = "fail", str(e)[-TAIL - 100:]
    finally:
        stop.set()
        t.join(timeout=5)
    for i in range(REPORT_TRIES):
        try:
            R.call("POST", f"/api/jobs/{job['id']}/{action}", {"host": host_id(cfg), "result": body}, cfg=cfg)
            break
        except R.RemoteError as e:
            if e.status >= 500 and i < REPORT_TRIES - 1:   # the Worker's own trouble: worth another try
                say(f"job {job['id']}: report failed ({e}), trying again")
                sleep(POLL)
                continue
            if e.status != 409:
                raise
            say(f"job {job['id']}: lease lost, result dropped")   # another host has it now
            break
        except OSError as e:   # the network: a lost report would re-run the job after the lease
            if i == REPORT_TRIES - 1:
                raise
            say(f"job {job['id']}: report failed ({e}), trying again")
            sleep(POLL)
    say(f"job {job['id']}: {action}")
    if action == "done" and job["kind"] in MAKES_VIDEO and job.get("slot_id"):
        # the new cut goes up now, as after a song mix: the loop's own sync only runs when the queue
        # is idle, so with edits queued back to back the app kept playing the old cut
        try:
            sync_videos([job["client"]], cfg, job["slot_id"])
        except Exception as e:  # noqa: BLE001 — the loop's sync sends it later
            say(f"{job['client']}/{job['slot_id']}: the new cut not sent yet ({e})")
    return True


def own_token(cfg: dict) -> None:
    """`renew`, from the loop: a Worker that cannot give the token now (an older one has no such
    route) does not keep the PC from its jobs; a refused sign-in is the loop's to hear."""
    try:
        if renew(cfg):
            say("this PC's own token saved: signing out of the dashboard does not stop it")
    except R.RemoteError as e:
        if e.status == 401:
            raise
        say(f"this PC's own token not given: {e}")


def bundle_sync(cfg: dict) -> bool:
    """A PC set up by the installer (spine/pc.py): the Worker's keys into .env.local and a folder
    for each of its user's clients. True when a newer bundle waits. Nothing on a checkout."""
    if not P.installed():
        return False
    try:
        return P.newer(P.sync(cfg))
    except R.RemoteError as e:
        if e.status == 401:
            raise
        say(f"the Worker's keys and clients not read: {e}")
    except OSError as e:
        say(f"the Worker's keys and clients not read: {e}")
    return False


def run(cfg: dict, *, sleep=time.sleep) -> int:
    """Register, then poll until the Worker refuses the sign-in (3) or, on a PC the installer set
    up, a newer bundle waits (P.UPDATE: the launcher installs it and starts this again). `serve`
    keeps it up."""
    bundle_sync(cfg)   # before the first register: the user's clients have their folders here
    reg = register(cfg)
    say(f"host {host_id(cfg)} registered: clients {reg['clients']}" + (f", not a member of {reg['dropped']}" if reg.get("dropped") else ""))
    held = host_clients()
    asked = None
    while True:
        try:
            if asked is None or time.monotonic() - asked >= TOLD:
                again = asked is not None
                asked = time.monotonic()
                own_token(cfg)
                if again and bundle_sync(cfg):   # between two jobs, never in one
                    say("a newer bundle waits: stopping for it")
                    return P.UPDATE
            if host_clients() != held:   # a learn job made a client's folder here: this PC holds it now
                reg, held = register(cfg), host_clients()
                say(f"registered again: clients {reg['clients']}")
            if not once(cfg, sleep=sleep):
                for done in sync_videos(reg["clients"], cfg) + sync_formats(reg["clients"], cfg) + sync_music(reg["clients"], cfg):
                    say(f"{done}: sent up")
                sleep(POLL)
        except R.RemoteError as e:
            if e.status == 401:
                return 3
            say(f"worker error: {e}")
            sleep(POLL)
        except OSError as e:   # the network: try again next minute
            say(f"network: {e}")
            sleep(POLL)


def serve(cfg: dict, *, sleep=time.sleep, clock=time.monotonic) -> int | None:
    """`run`, for good (the systemd unit's command): nothing ends it but a stop. A refused sign-in
    is asked again every minute with worker.json read anew, so the PC is back at work, with no
    restart, as soon as its token counts again or `login` wrote a new one. Until then the
    dashboard's pages say this PC is not answering."""
    told = None
    while True:
        refused = False
        try:
            if run(cfg, sleep=sleep) == P.UPDATE:
                return P.UPDATE
            refused = True   # otherwise `run` ends on a refused sign-in only
        except R.RemoteError as e:   # its first register
            refused = e.status == 401
            if not refused:
                say(f"worker error: {e}")
        except OSError as e:
            say(f"network: {e}")
        if refused and (told is None or clock() - told >= TOLD):
            told = clock()
            say("the Worker refuses this PC's sign-in: asking again every minute. If it stays refused: python -m spine.worker login <api>")
        sleep(POLL)
        cfg = R.config() or cfg


def main(argv: list[str]) -> int:
    if os.name == "nt":   # every file here is UTF-8, which is not Windows' code page: this process and the jobs it starts
        os.environ["PYTHONUTF8"] = "1"
        if not sys.flags.utf8_mode:   # started without -X utf8: start again with it
            return subprocess.call([sys.executable, "-X", "utf8", "-m", "spine.worker", *argv])
    if argv[:1] == ["login"] and len(argv) in (2, 4):
        login(argv[1], argv[3] if len(argv) == 4 and argv[2] == "--token" else None)
        return 0
    cfg = R.config()
    if not cfg:
        print("no Worker configured: python -m spine.worker login <api-url>"); return 2
    if argv == ["run"]:
        return serve(cfg) or 0
    if argv == ["once"]:
        register(cfg)
        once(cfg)
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
