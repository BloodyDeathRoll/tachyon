#!/usr/bin/env python3
"""The PC-side code as one zip, put on the Worker for the members' PCs (the repository is
private: a member's PC gets its code from the Worker, deploy/worker/src/pc.ts).

    python3 deploy/bundle-pc.py                       # build from HEAD and send it up
    python3 deploy/bundle-pc.py --out bundle.zip      # build only
    python3 deploy/bundle-pc.py --api URL --token T   # another Worker than ~/.tachyon/worker.json's

Run it on main after a merge that changes what a PC runs; every installed PC takes the new
bundle within the hour, between two jobs (spine/pc.py), and nobody reinstalls anything. The
sender must be an admin.

In the zip: what `git archive` gives for PATHS at the commit (tracked files only, so no media, no
client folder, no secret; a symlink as the file it names), plus bundle.json: {"version": "<commit date>.<short sha>", "files":
[...], "deps": <a hash of what the setup installs>}. Standard library only.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import posixpath
import subprocess
import sys
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PATHS = ["spine", "tools", "engines", "skills", "data", "dashboard/brand", "dashboard/fonts", "pyproject.toml",
         "deploy/setup-pc.ps1", "deploy/install-pc.ps1", "deploy/run-pc.ps1", "deploy/pc-env.ps1"]
DEPS = ["pyproject.toml", "engines/remotion/package.json", "engines/remotion/package-lock.json", "deploy/setup-pc.ps1"]   # a change here: the setup runs again on every PC
MEDIA = (".mp4", ".mov", ".webm", ".jpg", ".jpeg", ".png", ".gif", ".webp", ".wav", ".mp3")
MAX = 40 * 1024 * 1024   # the Worker's limit (src/pc.ts BUNDLE_MAX)


def git(*args: str) -> bytes:
    return subprocess.run(["git", *args], cwd=ROOT, check=True, capture_output=True).stdout


def build(ref: str = "HEAD") -> tuple[bytes, str]:
    """The zip and its version."""
    sha = git("rev-parse", "--short=7", ref).decode().strip()
    day = git("show", "-s", "--format=%cs", ref).decode().strip()
    version = f"{day}.{sha}"
    # the files as the commit has them, whatever this PC's line-ending setting is
    src = zipfile.ZipFile(io.BytesIO(git("-c", "core.autocrlf=false", "-c", "core.eol=lf", "archive", "--format=zip", ref, "--", *PATHS)))
    names = sorted(n for n in src.namelist() if not n.endswith("/"))
    bad = [n for n in names if n.lower().endswith(MEDIA) or n.startswith("clients/") or ".env" in Path(n).name]
    if bad:
        raise SystemExit(f"not for a bundle: {', '.join(bad[:5])}")
    missing = [p for p in ("spine/worker.py", "spine/pc.py", "deploy/install-pc.ps1", "deploy/run-pc.ps1", "deploy/pc-env.ps1", "deploy/setup-pc.ps1") if p not in names]
    if missing:
        raise SystemExit(f"{ref} has no {', '.join(missing)}: not a commit a PC can run")
    deps = hashlib.sha256(b"".join(src.read(n) for n in DEPS if n in names)).hexdigest()[:16]
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for n in names:
            info, data = src.getinfo(n), src.read(n)
            if (info.external_attr >> 16) & 0o170000 == 0o120000:   # a symlink: Windows has none without rights, so the file it names
                target = posixpath.normpath(posixpath.join(posixpath.dirname(n), data.decode()))
                data = git("show", f"{ref}:{target}")
                info = zipfile.ZipInfo(n, date_time=info.date_time)
                info.external_attr = 0o100644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            z.writestr(info, data)
        z.writestr("bundle.json", json.dumps({"version": version, "files": names, "deps": deps}, indent=1) + "\n")
    return out.getvalue(), version


def send(data: bytes, version: str, api: str, token: str) -> dict:
    req = urllib.request.Request(
        api.rstrip("/") + "/api/admin/pc/bundle", data=data, method="PUT",
        headers={"Authorization": f"Bearer {token}", "User-Agent": "tachyon-pc/1", "Content-Type": "application/zip",
                 "Content-Length": str(len(data)), "X-Version": version, "X-Sha256": hashlib.sha256(data).hexdigest()})
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise SystemExit(f"the Worker refused the bundle: {e.code} {e.read()[:300].decode(errors='replace')}") from None


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--ref", default="HEAD", help="the commit to bundle (default HEAD)")
    ap.add_argument("--out", help="write the zip here and do not send it")
    ap.add_argument("--api", help="the Worker's address (default: ~/.tachyon/worker.json)")
    ap.add_argument("--token", help="an admin's token (default: ~/.tachyon/worker.json)")
    a = ap.parse_args()
    data, version = build(a.ref)
    if len(data) > MAX:
        raise SystemExit(f"the bundle is {len(data) / 1e6:.1f} MB: over the Worker's {MAX // 1024 // 1024} MB")
    print(f"bundle {version}: {len(data) / 1e6:.2f} MB, sha256 {hashlib.sha256(data).hexdigest()}")
    if a.out:
        Path(a.out).write_bytes(data)
        print(f"written to {a.out}")
        return 0
    api, token = a.api, a.token
    if not (api and token):
        cfg = json.loads((Path.home() / ".tachyon" / "worker.json").read_text())
        api, token = api or cfg["api"], token or cfg["token"]
    print(f"sent to {api}: {send(data, version, api, token)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
