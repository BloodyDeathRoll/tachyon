"""Reject with notes → a new render (dashboard video page).

    python -m spine.revise run <client> <slot>     # what the dashboard spawns
    python -m spine.revise render <client> <slot>  # render only (no edit), e.g. a first cut

A slot's meta.json carries its film:
    "film": {"engine": "remotion", "reel": "Showreel", "story": "ShowreelStory",
             "source": "engines/remotion/src/Showreel.tsx",
             "music": "clients/rosa/assets/music/old-steel-449645.mp3"}

Flow: REJECTED → SCRIPTED → (claude -p edits the film source per the notes) → render reel +
story → music → cover → safe-zone check (a flagged cut is looked at) → RENDERED → QA → NEEDS_APPROVAL. The previous
version moves to posts/<slot>/versions/vN/. Progress in posts/<slot>/revise.json, which the
dashboard reads for the "Re-rendering" tag.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

from . import brand as B
from . import clients as C
from . import jobs as J
from . import limit as LIM
from . import plat
from .db import DB
from .remote import RemoteError

ROOT = Path(__file__).resolve().parent.parent
REMOTION = ROOT / "engines" / "remotion"
EDIT_TIMEOUT = 25 * 60
LOOK_TIMEOUT = 5 * 60   # the safe-zone vision pass: one read of one or two sheets
RENDER_TIMEOUT_MS = 180_000   # delayRender limit; large stock clips took > 28 s to fetch
SAT_PY = plat.sh(plat.venv_python(Path.home() / ".cache" / "tachyon-sat" / "venv"))   # rasterio, for tools/spotfilm/sat.py; as a prompt writes it
# the app's spot list and the country view of a map film: without them a film writer stopped to ask for
# a command nobody could approve, and a weekly run wrote 9 of 14 films not at all (W51, 2026-12-11)
LOOKUPS = f"WebSearch Bash({plat.VENV} tools/spots.py:*) Bash({plat.VENV} tools/spotfilm/country.py:*)"   # WebSearch: a spot's season
ALLOWED = f"Read Edit Write Glob Grep Bash(npx tsc:*) Bash(npx remotion still:*) Bash(cd:*) Bash({plat.VENV} -m spine.capture:*) Bash({plat.VENV} tools/footage.py:*) Bash({SAT_PY} tools/spotfilm/sat.py:*) {LOOKUPS}"
# engine "html" (Claude's own HTML film, spine/render.py): Playwright lives in the venv, not in the cron/dashboard python
VENV_PY = str(plat.venv_python(ROOT / ".venv")) if plat.venv_python(ROOT / ".venv").exists() else sys.executable
ALLOWED_HTML = (f"Read Edit Write Glob Grep Bash(cp:*) Bash(mkdir:*) Bash(ls:*) Bash({plat.VENV} -m spine.render:*) "
                f"Bash({plat.VENV} -m spine.capture:*) Bash({plat.VENV} tools/footage.py:*) Bash({SAT_PY} tools/spotfilm/sat.py:*) {LOOKUPS}")


def tools(allowed: str) -> list[str]:
    """"Read Bash(npx tsc:*) ..." → one --allowedTools argument per tool: a rule can hold spaces
    ("Bash(.venv/bin/python -m spine.capture:*)"), so a plain split would hand claude "-m"."""
    out, cur, depth = [], "", 0
    for ch in allowed:
        depth += (ch == "(") - (ch == ")")
        if depth < 0:
            raise ValueError(f"unbalanced parentheses in allowed tools: {allowed!r}")
        if ch.isspace() and not depth:
            if cur:
                out.append(cur)
            cur = ""
        else:
            cur += ch
    if depth:
        raise ValueError(f"unbalanced parentheses in allowed tools: {allowed!r}")
    return out + ([cur] if cur else [])


def capture_hint(client: str) -> str:
    """Films are built from real app screens only; when the one a note needs is missing, take it."""
    return f"""
App screens: only real captures of the live app. If the one you need is not in
engines/remotion/public/captures (dark) or captures-light (light), take it from the repo root:
`{plat.VENV} -m spine.capture {client} --shot <name> <path> [--theme light] [--at <lat>,<lon>] --out engines/remotion/public/captures`
(`--out .../captures-light` for light). <path> is the app route (/charts, /map, /spot/<id>, ...);
--at sets the phone's location, and Charts and Map open on it (e.g. --at 25,-80 for the Americas).
Read the new PNG before you use it.{lookup_hint(client)}"""


def lookup_hint(client: str) -> str:
    """What a film writer needs and has no other way to get: the app's spots and the wide map.
    Each was a film not written in W51 (2026-12-11)."""
    return f"""
Spots: only a spot that has a page in the app. Look it up before you use it:
`{plat.VENV} tools/spots.py {client} find <name, town or country>` (or `near <lat> <lon> [km]`) lists
each spot's id, place, lat,lon, today's rating, page (/spot/<id>) and `new` or `used in <post>`. A town is
not a spot: take one of its listed breaks and name it as the app does, with its country. When the brief's
spot has no line (no page in the app), replace it with one from
`{plat.VENV} tools/spots.py {client} pumping [country or region]`: spots no post has used, for
intermediate to expert surfers. Take one in its high season this month, by a source WebSearch finds
(a surf guide's page for that break or its coast), not by today's rating. Never replace it with a spot marked used.
Maps: the country or continent view is `{plat.VENV} tools/spotfilm/country.py <lat> <lon> <width_km> <out_prefix> [px]`
(NASA Blue Marble, writes <out_prefix>.jpg). The close view is
`{SAT_PY} tools/spotfilm/sat.py <lat> <lon> <width_km> <out_prefix> [px]`, a real satellite pass: keep it to
100 km wide or less (a 140 km pass timed out) and use country.py for anything wider."""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def status_path(client: str, slot: str) -> Path:
    return C.client_dir(client) / "posts" / slot / "revise.json"


def status(client: str, slot: str) -> dict | None:
    p = status_path(client, slot)
    return json.loads(p.read_text()) if p.exists() else None


def _write_status(client: str, slot: str, **kw) -> dict:
    cur = status(client, slot) or {}
    cur.update(kw, updated_at=now())
    status_path(client, slot).write_text(json.dumps(cur, indent=1))
    return cur


def begin(client: str, slot: str, notes: str) -> None:
    """The notes recorded before the job runs: the dashboard after REJECTED, or the host from a
    revise job's payload."""
    prev = status(client, slot) or {}
    rounds = prev.get("rounds", [])
    rounds.append({"notes": notes, "at": now()})
    _write_status(client, slot, state="running", step="queued", notes=notes, rounds=rounds, error=None,
                  skip_edit=False, revoice=False, changes=None, kind=None, no_change=False)


def begin_again(client: str, slot: str) -> None:
    """The status before a failed job re-runs with the same notes (retry, or a host given the same
    payload again). If it got past the edit, only render again: the film source already has the
    change; editing twice would apply it twice."""
    st = status(client, slot) or {}
    _write_status(client, slot, state="running", step="queued", error=None,
                  skip_edit=st.get("step") in ("voicing", "rendering", "finishing"), revoice=st.get("step") == "voicing")


def start(client: str, slot: str, notes: str) -> None:
    """Called by the dashboard after REJECTED: record the notes and spawn the job detached."""
    begin(client, slot, notes)
    _spawn(client, slot)


def _spawn(client: str, slot: str) -> None:
    try:
        J.spawn("revise", client, slot, ["spine.revise", "run", client, slot], C.client_dir(client) / "posts" / slot / "revise.log")
    except (OSError, RemoteError) as e:   # nothing is running: the page must not say so
        _write_status(client, slot, state="failed", error=f"could not start: {e}", failed_at=now())
        raise


def failed(client: str, slot: str) -> bool:
    return (status(client, slot) or {}).get("state") == "failed"


def settle(db: DB, client: str, slot: str) -> None:
    """A failed re-render leaves the previous cut in place: put the slot back to NEEDS_APPROVAL so
    the operator can approve it or send new notes (older failures left it stuck in REJECTED)."""
    if failed(client, slot) and db.post(slot)["state"] == "REJECTED":
        db.set_state(slot, "NEEDS_APPROVAL", note="re-render failed; the previous cut stands")


def dismiss(client: str, slot: str) -> None:
    if failed(client, slot):
        _write_status(client, slot, state="dismissed")


def retry(client: str, slot: str, db: DB) -> bool:
    """Re-run the last failed job with the same notes. If it got past the edit, only render again
    (the film source already has the change; editing twice would apply it twice)."""
    st = status(client, slot) or {}
    if st.get("state") != "failed":
        return False
    if db.post(slot)["state"] == "NEEDS_APPROVAL":
        db.set_state(slot, "REJECTED", note="re-run after a failed render")
    begin_again(client, slot)
    try:
        _spawn(client, slot)
    except Exception as e:   # nothing is running: show the failure again, back to approval
        _write_status(client, slot, state="failed", step=st.get("step"), error=f"could not start: {e}", failed_at=now())
        settle(db, client, slot)
        raise
    return True


def _upload_intro(slot_dir: Path, film: dict) -> str:
    """An uploaded video has no film yet: the first edit builds one on the upload."""
    meta = json.loads((slot_dir / "meta.json").read_text())
    if not meta.get("upload") or (ROOT / film["source"]).exists():
        return ""
    return f"""
This video was uploaded by hand and has no film yet. First create {film['source']}: it exports
`export const SECONDS = {meta.get('duration_s') or 10};` and `export default` a component
`({{ variant }}: {{ variant: Variant }}) => ...` that plays staticFile("{meta['upload']}") full frame
(OffthreadVideo, objectFit cover, muted: the soundtrack is mixed in afterwards) for the whole
duration. Study engines/remotion/src/lib.tsx and one film in engines/remotion/src/films first and
use the same language for anything you add. Then apply the notes on top of it.
"""


def _vo_intro(slot_dir: Path) -> str:
    vo = json.loads((slot_dir / "meta.json").read_text()).get("voiceover")
    if not vo:
        return ""
    return f"""
The video has a voice-over, spoken from {vo.get('start', 0)} s: the script is the "voiceover" →
"script" field of {plat.sh(slot_dir.relative_to(ROOT))}/meta.json. If a note is about what the voice says, or
your edit changes the film's message, rewrite that field (edit nothing else in meta.json): the
pipeline records it again in the same voice, in one take. Keep it casual first person, about as
long as now, and true to clients/<client>/product.md."""


def _motion_intro(slot_dir: Path) -> str:
    from . import week as W   # week imports this module
    if (json.loads((slot_dir / "meta.json").read_text()).get("film") or {}).get("engine") == "html":
        return ""
    try:
        mid = json.loads((slot_dir / "meta.json").read_text()).get("motion")
    except (OSError, ValueError):
        mid = None
    m = W.motion_styles().get(mid or "")
    now = f'"{m.get("style") or m["title"]}" ({m["url"]})' if m else "the house look"
    return f"""
Motion style: this reel uses {now}. If the notes name another style, find it by its `style`
name in engines/remotion/motion.yaml, rebuild the motion in it (adapt it, never copy the piece)
and set "motion" to its id in {plat.sh(slot_dir.relative_to(ROOT) if slot_dir.is_relative_to(ROOT) else slot_dir)}/meta.json.
"""


def _prompt(client: str, slot: str, film: dict, notes: str, slot_dir: Path) -> str:
    return f"""You are revising one Instagram reel for the client "{client}" (slot {slot}).{_upload_intro(slot_dir, film)}
The operator rejected the current cut with these notes:

---
{notes}
---
{_motion_intro(slot_dir)}
{_engine_intro(film, slot_dir)}
If a note is about the post text, edit {plat.sh(slot_dir.relative_to(ROOT))}/caption.txt instead.{_vo_intro(slot_dir)}{capture_hint(client) if B.app(client) else ""}

Rules: keep every text and UI element inside the safe box (SAFE in lib.tsx); numbers only from
clients/{client}/product.md; never "comment for the link"; no AI-generated footage; new footage only via
{plat.VENV} tools/footage.py (search, then get: never a clip any post used); maps are real satellite
imagery only, never drawn; never "wind can only polish" or any wind-polishes line; no footage credit on
the video ("Footage: Pixabay" or any line that names where a clip came from, not on the end card either): if
the film shows one, take it out. The footage credit is a line of the post text, kept there by itself
(spine/caption.py): do not write or remove it.
{_check_intro(film, slot_dir)}
Do every note in full. You have full access: edit any file a note needs (the film, the slot's
meta.json, captures) and run any script it needs (e.g. Playwright to reshoot app frames). Never stop
to ask for approval and never leave a note undone as "out of scope".
To drop the voice-over, delete the "voiceover", "voiceover_script" and "voiceover_voice" keys from
{plat.sh(slot_dir.relative_to(ROOT) if slot_dir.is_relative_to(ROOT) else slot_dir)}/meta.json.
Do not render the video, do not commit. End with one line per change you made."""


def _engine_intro(film: dict, slot_dir: Path) -> str:
    if film.get("engine") == "html":
        return (f"The film is one self-contained HTML page with its film.json in {film['dir']}/ (window.__film.seek(t)\n"
                f"drives every frame; ?variant=reel|story). Edit the files in that folder; copy any new asset into it.")
    return f"""The film is a Remotion composition. Edit its source: {film['source']} (and
engines/remotion/src/lib.tsx if the change needs it). Composition ids: reel
"{film['reel']}", story "{film['story']}" (engines/remotion/src/Root.tsx; durations come from
the constants exported by the film file)."""


def _check_intro(film: dict, slot_dir: Path) -> str:
    if film.get("engine") == "html":
        return (f"Paths here are relative to the repo root {plat.sh(ROOT)}, where your shell starts. Check frames with\n"
                f"`{plat.VENV} -m spine.render {film['dir']} --still <seconds> {plat.sh(slot_dir / '.still.png')}` and look at them.")
    return f"""Paths here are relative to the repo root {plat.sh(ROOT)}; your shell starts in engines/remotion.
After editing, run `npx tsc --noEmit -p .` and fix any error. Check frames with
`npx remotion still src/index.ts {film['reel']} {plat.sh(slot_dir / '.still.png')} --frame=N` and look at them."""


def _edit(client: str, slot: str, film: dict, notes: str, slot_dir: Path) -> str:
    # shell in engines/remotion so the npx checks match ALLOWED; --add-dir reaches the slot files
    html = film.get("engine") == "html"
    cmd, kw = plat.call(["claude", "-p", _prompt(client, slot, film, notes, slot_dir),
                         "--allowedTools", *tools(ALLOWED_HTML if html else ALLOWED), "--permission-mode", "bypassPermissions", "--add-dir", str(ROOT), "--model", plat.CLAUDE_MODEL])
    try:
        r = subprocess.run(cmd, cwd=ROOT if html else REMOTION, capture_output=True, text=True, timeout=EDIT_TIMEOUT, **kw)
    except subprocess.TimeoutExpired:   # the command line itself is no reason anyone can read
        raise RuntimeError(f"Claude did not finish the edit within {EDIT_TIMEOUT // 60} min") from None
    finally:
        (slot_dir / ".still.png").unlink(missing_ok=True)
    LIM.check(r.returncode, r.stdout, r.stderr)   # its text carries the lines the video page reads to pause Re-run
    if r.returncode != 0:
        raise RuntimeError(f"claude edit failed: {LIM.reason(r.returncode, r.stdout, r.stderr)[-400:]}")
    return r.stdout.strip()


def _typecheck() -> tuple[bool, str]:
    try:
        cmd, kw = plat.call(["npx", "tsc", "--noEmit", "-p", "."])
        r = subprocess.run(cmd, cwd=REMOTION, capture_output=True, text=True, timeout=300, **kw)
        return r.returncode == 0, r.stdout
    except subprocess.TimeoutExpired:
        return False, "type check timed out"


def _register_if_new(film: dict) -> None:
    """A film created by the edit (an upload's first one) must be registered before rendering."""
    from . import week as W
    src = ROOT / film["source"]
    if not src.exists() or src.parent != W.FILMS:   # Showreel/Favorites sit in src/, registered in Root.tsx
        return
    with open(W.FILMS / ".formats.lock", "a") as lk:   # the same lock the format layouts take
        plat.lock(lk)
        if f'"./{film["reel"]}"' in (W.FILMS / "index.ts").read_text():
            return
        before = (W.FILMS / "index.ts").read_text()
        W.register(film["reel"])
        ok, out = _typecheck()
        if not ok:
            (W.FILMS / "index.ts").write_text(before)
            (ROOT / film["source"]).unlink(missing_ok=True)   # a fresh start next time (an upload's first film)
            raise RuntimeError(f"the film does not typecheck: {out[-300:]}")


def _run(cmd: list[str], cwd: Path = ROOT) -> None:
    argv, kw = plat.call(cmd)
    r = subprocess.run(argv, cwd=cwd, capture_output=True, text=True, **kw)
    if r.returncode != 0:
        raise RuntimeError(f"{cmd[0]} failed: {(r.stderr or r.stdout).strip()[-400:]}")


def _duration(p: Path) -> float:
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(p)],
                       capture_output=True, text=True)
    return float(r.stdout.strip())


def render(client: str, slot: str) -> dict:
    """Render reel + story with music into the slot. Returns the safe-zone verdicts."""
    slot_dir = C.client_dir(client) / "posts" / slot
    meta = json.loads((slot_dir / "meta.json").read_text())
    film = meta["film"]
    music = ROOT / film["music"] if film.get("music") else None
    if not music and meta.get("upload"):   # a film built on an upload keeps the upload's own sound
        music = REMOTION / "public" / meta["upload"]
    tmp = slot_dir / ".render"
    tmp.mkdir(exist_ok=True)
    out = {}
    for variant in ("reel", "story"):
        raw = tmp / f"{variant}.mp4"
        if film.get("engine") == "html":
            _run([VENV_PY, "-m", "spine.render", str(ROOT / film["dir"]), str(raw), "--variant", variant])
        else:
            _run(["npx", "remotion", "render", "src/index.ts", film[variant], str(raw), "--log=error", f"--timeout={RENDER_TIMEOUT_MS}"], cwd=REMOTION)
        dst = tmp / f"{variant}-final.mp4"
        d = _duration(raw)
        if music:
            _run(["ffmpeg", "-v", "error", "-y", "-i", str(raw), "-i", str(music), "-map", "0:v", "-map", "1:a?",
                  "-c:v", "copy", "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
                  "-af", f"afade=t=out:st={max(0.0, d - 1.5):.2f}:d=1.5", "-shortest",
                  "-map_metadata", "-1", "-movflags", "+faststart", str(dst)])
        else:
            _run(["ffmpeg", "-v", "error", "-y", "-i", str(raw), "-c", "copy", "-map_metadata", "-1",
                  "-movflags", "+faststart", str(dst)])
        out[variant] = dst
        meta["duration_s"] = round(d, 2)
    # keep the previous cut
    if (slot_dir / "video.mp4").exists():
        vdir = slot_dir / "versions"
        n = len(list(vdir.glob("v*"))) + 1 if vdir.exists() else 1
        keep = vdir / f"v{n}"
        keep.mkdir(parents=True, exist_ok=True)
        for f in ("video.mp4", "video-story.mp4", "cover.jpg", "caption.txt", "vo.wav"):
            if (slot_dir / f).exists():
                shutil.copy2(slot_dir / f, keep / f)
    shutil.move(out["reel"], slot_dir / "video.mp4")
    shutil.move(out["story"], slot_dir / "video-story.mp4")
    shutil.rmtree(tmp, ignore_errors=True)
    (slot_dir / "meta.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n")
    from . import tracks as T   # level the music, add the voice-over, honour the picked track
    if T.current_track(client, slot) or meta.get("voiceover"):
        T.apply(client, slot)
    at = (meta.get("thumb_offset") or 1500) / 1000
    _run(["ffmpeg", "-v", "error", "-y", "-ss", f"{min(at, meta['duration_s'] - 0.1):.2f}", "-i",
          str(slot_dir / "video.mp4"), "-frames:v", "1", "-q:v", "3", str(slot_dir / "cover.jpg")])
    (slot_dir / "meta.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n")
    from . import caption as CAP   # the footage credit is a line of the post text, never on the video
    CAP.credit_slot(client, slot)
    return safe_zone_verdicts(slot_dir)


_BAND = re.compile(r"^\s*(top|bottom|left|right)\s+band .*\(([\d.]+)x safe box\)", re.M)
SAFE_FILES = (("reel", "video.mp4"), ("story", "video-story.mp4"))


def _one_line(text: str, most: int = 300) -> str:
    return " ".join(str(text).split())[:most].rstrip(" .;,") or "no reason given"


def _look(slot_dir: Path, flagged: dict[str, str]) -> dict[str, tuple[bool, str]]:
    """The safe-zone vision pass. Claude reads the overlay sheet of each flagged file
    ({variant: file name}) and says whether something the viewer must read or see sits in a band
    Instagram covers. Returns {variant: (safe, what it saw)}; raises when there is no answer."""
    if not plat.which("claude"):
        raise RuntimeError("no Claude on this PC")
    cdir = slot_dir / ".safezone"
    cdir.mkdir(exist_ok=True)
    try:
        sheets = []
        for variant, f in flagged.items():
            out = cdir / f"{variant}.jpg"
            every = max(_duration(slot_dir / f) / 8, 0.5)   # eight frames, large enough to read
            _run([sys.executable, "tools/safezone.py", "overlay", str(slot_dir / f), str(out), "--variant", variant,
                  "--every", f"{every:.2f}", "--width", "360", "--cols", "4"])
            shown = out.relative_to(ROOT) if out.is_relative_to(ROOT) else out
            sheets.append(f"{variant.upper()}: {plat.sh(shown)}")
        form = "\n".join(f"{v.upper()}: SAFE - <what is in the bands>\n{v.upper()}: UNSAFE - <what is in a band, which band, which frame>"
                         for v in flagged)
        prompt = f"""Check the Instagram safe zones of one finished video. Read each image:
{chr(10).join(sheets)}
A sheet is frames of the video in time order, left to right, top to bottom. The green box is the
safe area. The tinted bands are where Instagram covers the video: red is cut off in the feed
preview, orange lies under Instagram's own caption, buttons and header.
An edge counter flagged these sheets. It cannot tell what the edges are, so look and decide.
UNSAFE: something the viewer must read or see to get the video sits in a tinted band, in whole or
cut by the band's edge: a headline, a caption line, a number or label the film points at, the logo,
the web address, a call to action.
SAFE: the bands hold only background: footage, gradients, particles, or the rest of a phone screen
or app page that continues past the part the film is showing.
End with one verdict line for each sheet, exactly one of its two forms:
{form}"""
        cmd, kw = plat.call(["claude", "-p", prompt, "--allowedTools", "Read", "--permission-mode", "acceptEdits", "--model", plat.CLAUDE_MODEL])
        try:
            r = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, timeout=LOOK_TIMEOUT, **kw)
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"Claude did not finish within {LOOK_TIMEOUT // 60} min") from None
        LIM.check(r.returncode, r.stdout, r.stderr)
        if r.returncode != 0:
            raise RuntimeError(f"claude failed: {LIM.reason(r.returncode, r.stdout, r.stderr)[-200:]}")
        seen = {}
        for variant in flagged:
            m = re.findall(rf"^\W*{variant}\W*:\W*(UNSAFE|SAFE)\b[\s*:–—-]*(.*)$", r.stdout, re.I | re.M)
            if not m:
                raise RuntimeError(f"no answer for the {variant}")
            seen[variant] = (m[-1][0].upper() == "SAFE", _one_line(m[-1][1]))
        return seen
    finally:
        shutil.rmtree(cdir, ignore_errors=True)


def safe_zone_verdicts(slot_dir: Path, look=None) -> dict:
    """The safe-zone lines of qa.md, for the reel and the story. tools/safezone.py counts edges in
    the bands Instagram covers; it cannot tell a headline from the rest of a phone screen, so its
    FAIL never fails QA by itself. A FAIL is looked at (`_look`), and that look has the final word:
    PASS when only background is there, FAIL with what and where when not. With no look (no Claude
    on this PC, its limit, an answer nobody can read) the number stays a warning."""
    out, flagged, bands = {}, {}, {}
    for variant, f in SAFE_FILES:
        r = subprocess.run([sys.executable, "tools/safezone.py", "check", str(slot_dir / f), "--variant", variant,
                            "--every", "1"], cwd=ROOT, capture_output=True, text=True)
        out[variant] = (r.stdout.strip().splitlines() or ["VERDICT: ?"])[-1]
        if out[variant].startswith("VERDICT: FAIL"):
            flagged[variant] = f
            over = [f"{name} {x}x" for name, x in _BAND.findall(r.stdout) if float(x) > 0.6]
            bands[variant] = "edge count " + (", ".join(over) if over else "over 0.6x in a band")
    if not flagged:
        return out
    try:
        seen, why = (look or _look)(slot_dir, flagged), ""
    except Exception as e:   # no look is no verdict: the number alone only warns
        seen, why = None, _one_line(str(e).splitlines()[0] if str(e).strip() else type(e).__name__, 140)
        print(f"{slot_dir.name}: safe zones not looked at: {why}", file=sys.stderr)
    for variant in flagged:
        if seen is None:
            out[variant] = f"VERDICT: WARN ({bands[variant]}; not looked at: {why})"
        else:
            safe, said = seen[variant]
            out[variant] = f"VERDICT: {'PASS' if safe else 'FAIL'} (looked at: {said}; {bands[variant]})"
    return out


BANNED_LINE = re.compile(r"wind\W+(?:\w+\W+){0,4}polish|polish\w*\W+(?:\w+\W+){0,4}wind", re.I)   # operator ban 2026-12-04


# operator ban 2026-12-11: no footage credit on the video, it goes in the post text (spine/caption.py)
SCREEN_CREDIT = re.compile(r"\b(?:footage|video|clips?|music|credits?|source)\s*(?::|by|from|via)\s*(?:pixabay|pexels)\b", re.I)
_COMMENTS = re.compile(r"""<!--.*?-->|/\*.*?\*/|(?<![:"'\w/])//[^\n]*""", re.S)   # not the // of a URL


def screen_credit(source: Path) -> str | None:
    """The credit a film draws on the video ("Footage: Pixabay"), read from its source with the
    comments left out; None when it draws none."""
    if not source.is_file():
        return None
    m = SCREEN_CREDIT.search(_COMMENTS.sub("", source.read_text(errors="ignore")))
    return m.group(0) if m else None


def banned_lines(slot_dir: Path) -> list[str]:
    """Files of the post that carry the banned wind-polishes line (caption, brief, voice-over, film)."""
    meta = slot_dir / "meta.json"
    film = json.loads(meta.read_text()).get("film", {}) if meta.exists() else {}
    files = [slot_dir / "caption.txt", slot_dir / "brief.md", meta, ROOT / film.get("source", "-")]
    return [f.name for f in files if f.is_file() and BANNED_LINE.search(f.read_text(errors="ignore"))]


def spec_verdicts(slot_dir: Path) -> dict:
    """The publish-time spec_check, run at QA: a file publish would refuse fails here instead."""
    from .publisher import spec_check
    out = {}
    hits = banned_lines(slot_dir)
    if hits:
        out["banned line"] = "VERDICT: FAIL (\"wind can only polish\" or a variant in " + ", ".join(hits) + ")"
    meta = slot_dir / "meta.json"
    film = json.loads(meta.read_text()).get("film", {}) if meta.exists() else {}
    credit = screen_credit(ROOT / film.get("source", "-"))
    if credit:
        out["credit on the video"] = f"VERDICT: FAIL (the film shows \"{credit}\": credits go in the post text, never on the video)"
    for variant, f in (("reel spec", "video.mp4"), ("story spec", "video-story.mp4")):
        if not (slot_dir / f).exists():
            continue   # no file yet (or no story): nothing Instagram could refuse; publish checks again
        issues = spec_check.check_file(slot_dir / f)
        out[variant] = "VERDICT: FAIL (" + "; ".join(issues) + ")" if issues else "VERDICT: PASS"
    return out


def _qa_md(slot: str, verdicts: dict, changes: str | None, notes: str | None) -> str:
    lines = [f"# QA · {slot} · {now()}", ""]
    if notes:
        lines += ["## Operator notes", "", notes, ""]
    if changes:
        lines += ["## Changes", "", changes, ""]
    lines += ["## Safe zones", ""] + [f"- {k}: {v}" for k, v in verdicts.items()]
    ok = not any(v.startswith("VERDICT: FAIL") for v in verdicts.values())   # the verdict, not a word in its reason
    lines += ["", f"VERDICT: {'APPROVED' if ok else 'NEEDS_REVISION'}"]
    return "\n".join(lines) + "\n"


class NoChange(RuntimeError):
    """The edit left the film, the caption and the voice-over script as they were."""


def _snapshot(slot_dir: Path, film: dict) -> tuple:
    if film.get("engine") == "html":   # the page, film.json and any asset it copied in
        d = ROOT / film["dir"]
        page = tuple(sorted((str(p.relative_to(d)), p.stat().st_mtime_ns, p.stat().st_size) for p in d.rglob("*")
                            if p.is_file() and p.name != ".still.png")) if d.exists() else None
        vo = json.loads((slot_dir / "meta.json").read_text()).get("voiceover") or {}
        return (page, read_text(slot_dir / "caption.txt"), vo.get("script"))
    src = ROOT / film["source"]
    vo = json.loads((slot_dir / "meta.json").read_text()).get("voiceover") or {}
    return (src.read_text() if src.exists() else None, read_text(slot_dir / "caption.txt"), vo.get("script"))


def read_text(p: Path) -> str | None:
    return p.read_text() if p.exists() else None


def _revoice(client: str, slot: str, before: str | None, slot_dir: Path) -> None:
    """A rewritten voice-over script is recorded again: one take, the same voice and start."""
    vo = json.loads((slot_dir / "meta.json").read_text()).get("voiceover") or {}
    if vo.get("script") and vo["script"] != before:
        from . import voice as V
        V.make_vo(client, slot, vo["script"], voice=vo.get("voice"), start=vo.get("start", V.START))


def run(client: str, slot: str) -> int:
    d = C.client_dir(client)
    slot_dir = d / "posts" / slot
    st = status(client, slot) or {}
    notes = st.get("notes") or ""
    db = DB.for_client(d)
    try:
        film = json.loads((slot_dir / "meta.json").read_text())["film"]
        if db.post(slot)["state"] == "NEEDS_APPROVAL":   # the Worker's Re-run only enqueues: a failed run left it here
            db.set_state(slot, "REJECTED", note="re-run after a failed render")
        if db.post(slot)["state"] == "REJECTED":
            db.set_state(slot, "SCRIPTED", note=f"revising: {notes[:200]}")
        if st.get("skip_edit"):
            changes = st.get("changes")
            if st.get("revoice"):   # the edit is in place; recording the voice-over failed
                _write_status(client, slot, step="voicing")
                _revoice(client, slot, st.get("vo_before"), slot_dir)
        else:
            _write_status(client, slot, step="editing")
            before = _snapshot(slot_dir, film)
            changes = _edit(client, slot, film, notes, slot_dir) if notes else None
            if notes and _snapshot(slot_dir, film) == before:   # same clip again: say why instead
                raise NoChange(changes or "The edit changed nothing.")
            _register_if_new(film)
            ok, out = _typecheck() if film.get("engine") != "html" else (True, "")   # the edit's own check is not proof it ran
            if not ok:
                raise RuntimeError(f"the film does not typecheck: {out[-300:]}")
            _write_status(client, slot, step="voicing", changes=changes, vo_before=before[2])
            _revoice(client, slot, before[2], slot_dir)
        _write_status(client, slot, step="rendering", changes=changes)
        verdicts = render(client, slot) | spec_verdicts(slot_dir)
        _write_status(client, slot, step="finishing")   # the new cut is in place from here on
        db.set_state(slot, "RENDERED")
        qa = _qa_md(slot, verdicts, changes, notes)
        (slot_dir / "qa.md").write_text(qa)
        db.set_state(slot, "QA", qa_verdict=qa.strip().splitlines()[-1])
        db.set_state(slot, "NEEDS_APPROVAL" if qa.rstrip().endswith("APPROVED") else "NEEDS_INPUT")
        _write_status(client, slot, state="done", step="done", verdicts=verdicts)
        return 0
    except Exception as e:  # surface it on the video page
        _write_status(client, slot, state="failed", error=str(e)[-1500:], failed_at=now(), no_change=isinstance(e, NoChange))
        try:   # the previous cut is untouched (files move only on success): back to approval
            cur = db.post(slot)["state"]
            if cur == "SCRIPTED":
                db.set_state(slot, "REJECTED", note=f"revision failed: {str(e)[:200]}")
            elif cur == "RENDERED":   # failed after the new cut was in place: it still needs a look
                db.set_state(slot, "QA", note=f"after-render step failed: {str(e)[:200]}")
            if db.post(slot)["state"] == "QA":
                db.set_state(slot, "NEEDS_APPROVAL")
            settle(db, client, slot)
        except Exception:
            pass
        print(f"revise failed: {e}", file=sys.stderr)
        return 1
    finally:
        db.close()


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[0] == "run":
        return run(argv[1], argv[2])
    if len(argv) == 3 and argv[0] == "render":
        print(json.dumps(render(argv[1], argv[2]), indent=1))
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
