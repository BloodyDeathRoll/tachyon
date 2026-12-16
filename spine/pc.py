"""A PC set up by the one-file installer (deploy/install-pc.ps1): it runs a bundle of this code
the Worker hands out, not a git checkout, and nobody types anything on it.

    python -m spine.pc sync      # the keys into .env.local, a folder for each of the user's clients
    python -m spine.pc update    # a newer bundle, if the Worker has one: 0 none, 10 updated,
                                 # 11 updated and what it installs changed: setup.pending is left
                                 # at the root until the setup has run again and ended well
    python -m spine.pc status    # this bundle's version, and the Worker's

The mark of such a PC is bundle.json at the root ({"version", "files", "deps"}, written by
deploy/bundle-pc.py into the zip). A checkout has none, and none of this runs there.

What the Worker says (GET /api/pc/state, deploy/worker/src/pc.ts):
  keys     the operator's GEMINI_API_KEY and PIXABAY_KEY: kept in .env.local, where spine/voice.py
           and tools/footage.py read them
  clients  the clients this user is a member of: each gets its folder with assets/ here, so the
           job loop registers them (spine/worker.py host_clients) and their jobs come to this PC
  bundle   the newest bundle's version and sha256: the job loop stops for it between two jobs
           (exit code UPDATE) and the launcher (deploy/run-pc.ps1) runs `update`, then the loop again
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import sys
import zipfile
from pathlib import Path

from . import clients as C
from . import remote as R

ROOT = Path(__file__).resolve().parent.parent
MARK = ROOT / "bundle.json"
PENDING = "setup.pending"   # at the root: what the bundle installs changed and the setup has not run through since (deploy/run-pc.ps1)
UPDATE = 4          # spine.worker's exit code: a newer bundle waits
UPDATED, DEPS = 10, 11   # `update`'s exit codes
KEYS = ("GEMINI_API_KEY", "PIXABAY_KEY")   # the only names taken from the Worker into .env.local


def installed() -> bool:
    return MARK.exists()


def mark() -> dict:
    try:
        return json.loads(MARK.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def version() -> str:
    return str(mark().get("version") or "")


def state(cfg: dict | None = None) -> dict:
    return R.call("GET", "/api/pc/state", cfg=cfg)


def env_file() -> Path:
    return Path(os.environ.get("TACHYON_ENV") or ROOT / ".env.local")


def keep_keys(keys: dict, path: Path | None = None) -> list[str]:
    """The Worker's keys into .env.local: a line per name, every other line left as it is. The
    names that changed."""
    path = path or env_file()
    want = {k: str(v).strip() for k, v in keys.items() if k in KEYS and v and "\n" not in str(v) and "\r" not in str(v)}
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        lines = []
    have = {line.split("=", 1)[0]: line.split("=", 1)[1] for line in lines if "=" in line and not line.startswith("#")}
    changed = sorted(k for k, v in want.items() if have.get(k) != v)
    if not changed:
        return []
    lines = [line for line in lines if line.split("=", 1)[0] not in changed] + [f"{k}={want[k]}" for k in changed]
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    tmp.replace(path)
    return changed


def hold(clients: list[str]) -> list[str]:
    """A folder with assets/ for each client, its brand text and grants pulled, so this PC
    registers as holding it. The ones made now; one that cannot be pulled is left for next time."""
    made = []
    for c in clients:
        d = C.CLIENTS / c
        if (d / "assets").is_dir() and (d / "grants.yaml").exists():
            continue
        try:
            C.pull(c)
        except (OSError, ValueError, R.RemoteError) as e:
            print(f"{c}: not held yet ({e})", flush=True)
            continue
        (d / "assets").mkdir(parents=True, exist_ok=True)
        made.append(c)
    return made


def sync(cfg: dict | None = None) -> dict:
    """The keys and the clients, as the Worker has them now. Its answer."""
    st = state(cfg)
    keep_keys(st.get("keys") or {})
    hold([c for c in st.get("clients") or [] if isinstance(c, str)])
    return st


def newer(st: dict) -> bool:
    b = st.get("bundle") or {}
    return bool(b.get("version")) and b["version"] != version()


def unpack(data: bytes, root: Path | None = None) -> dict:
    """A bundle's files over the ones here; a file of the last bundle that this one no longer has
    is removed. Nothing outside `root` is written, and nothing the bundle never listed is touched
    (clients/, .venv, .env.local, node_modules). The new bundle.json."""
    root = root or ROOT
    old = set()
    try:
        old = set(json.loads((root / "bundle.json").read_text(encoding="utf-8")).get("files") or [])
    except (OSError, ValueError):
        pass
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        names = [n for n in z.namelist() if not n.endswith("/")]
        for n in names:
            p = Path(n)
            if p.is_absolute() or ".." in p.parts or ":" in n or n.startswith(("/", "\\")):
                raise ValueError(f"the bundle names a file outside its folder: {n!r}")
        new = json.loads(z.read("bundle.json"))
        for n in names:
            if n == "bundle.json":
                continue
            dest = root / n
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_name(dest.name + ".new")
            tmp.write_bytes(z.read(n))
            tmp.replace(dest)
    for n in sorted(old - set(names)):
        p = Path(n)
        if p.is_absolute() or ".." in p.parts:
            continue
        (root / n).unlink(missing_ok=True)
    (root / "bundle.json").write_text(json.dumps(new, indent=1) + "\n", encoding="utf-8")   # last: a cut-off update runs again
    return new


def update(cfg: dict | None = None) -> int:
    """The Worker's bundle in place of this one, when it is another version."""
    before = mark()
    st = state(cfg)
    if not newer(st):
        return 0
    data = R.call("GET", "/api/pc/bundle", cfg=cfg, timeout=600, parse=False)
    if hashlib.sha256(data).hexdigest() != st["bundle"].get("sha"):
        # damaged on the way, or a newer bundle was put between the two requests: the next round asks again
        raise RuntimeError("the bundle is not the file its sha names: not installed (a newer one may just have been put; the next round fetches it)")
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        deps = json.loads(z.read("bundle.json")).get("deps")
    if deps != before.get("deps"):
        # said before the new bundle.json is written: a setup that fails, or a PC switched off
        # here, leaves the mark, and the launcher runs the setup until it ends well
        (ROOT / PENDING).write_text(f"{before.get('deps')} -> {deps}\n", encoding="utf-8")
    new = unpack(data)
    print(f"bundle {before.get('version') or '(none)'} -> {new.get('version')}", flush=True)
    return DEPS if deps != before.get("deps") else UPDATED


def main(argv: list[str]) -> int:
    if not installed():
        print("this is a checkout, not a bundle install: nothing to do")
        return 0
    if argv == ["sync"]:
        st = sync()
        print(f"clients: {', '.join(st.get('clients') or []) or 'none'}; keys: {', '.join(sorted(st.get('keys') or {})) or 'none'}")
        return 0
    if argv == ["update"]:
        return update()
    if argv == ["status"]:
        st = state()
        print(f"here: {version() or '(none)'}; the Worker: {(st.get('bundle') or {}).get('version') or '(none)'}")
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
