"""New stock footage for a film: search Pixabay videos, skip every clip a post has used, download one.

    .venv/bin/python tools/footage.py search "<query>" [n]      # unused hits: id, seconds, size, tags, page
    .venv/bin/python tools/footage.py get <pixabay_id> <out.mp4>

Operator rule (2026-12-04): every video uses footage no earlier post used. "Used" = any .mp4 under
clients/*/posts/ or engines/remotion/public/footage/ whose name starts with the Pixabay id
(Pixabay names its files <id>_large.mp4 or <id>-<n>_large.mp4); a downloaded clip keeps that name
pattern in a pixabay.json beside it, so the check sees it too.
API: https://pixabay.com/api/docs/#api_search_videos (key PIXABAY_KEY in .env.local; responses
must be cached 24 h, no mass downloads).
"""

from __future__ import annotations

import json
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE = Path.home() / ".cache" / "tachyon-footage"
DAY = 24 * 3600
UA = {"User-Agent": "Mozilla/5.0"}   # Pixabay answers 403 to Python's default agent


def key() -> str:
    for line in (ROOT / ".env.local").read_text().splitlines():
        if line.startswith("PIXABAY_KEY="):
            return line.split("=", 1)[1].strip()
    raise SystemExit("PIXABAY_KEY is not in .env.local")


def used_ids() -> set[int]:
    ids = set()
    for p in [*ROOT.glob("clients/*/posts/**/*.mp4"), *ROOT.glob("engines/remotion/public/footage/*.mp4")]:
        m = re.match(r"(\d+)(?:-\d+)?_(?:tiny|small|medium|large)\.", p.name)   # Pixabay's names; not "2026-w50-10-reef.mp4"
        if m:
            ids.add(int(m.group(1)))
    for p in [*ROOT.glob("clients/*/posts/**/pixabay.json"), *ROOT.glob("engines/remotion/public/footage/*.json")]:
        try:
            ids.update(int(i) for i in json.loads(p.read_text()).values())
        except (ValueError, AttributeError, TypeError):
            pass
    # clips renamed on download (c1.mp4) are named by their page URL in SOURCES.md, meta.json or the film
    for p in [*ROOT.glob("clients/*/posts/**/*.md"), *ROOT.glob("clients/*/posts/**/*.json"), *ROOT.glob("clients/*/posts/**/*.html")]:
        t = p.read_text(errors="ignore")
        ids.update(int(i) for i in re.findall(r"pixabay\.com/videos/(?:id-|[\w-]*?-)(\d+)/", t))
        ids.update(int(i) for i in re.findall(r"Pixabay[^\n]{0,60}?\((\d{3,7})\)", t, re.I))   # "a new Pixabay aerial clip (339840)"
    return ids


def _get(url: str) -> dict:
    CACHE.mkdir(parents=True, exist_ok=True)
    c = CACHE / (re.sub(r"\W+", "_", url.split("key=")[0] + url.split("&", 1)[-1])[:180] + ".json")
    if c.exists() and time.time() - c.stat().st_mtime < DAY:
        return json.loads(c.read_text())
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        data = json.loads(r.read())
    c.write_text(json.dumps(data))
    return data


def search(q: str, n: int = 20) -> list[dict]:
    url = f"https://pixabay.com/api/videos/?key={key()}&q={urllib.parse.quote_plus(q)}&video_type=film&per_page=50"
    used = used_ids()
    return [h for h in _get(url)["hits"] if h["id"] not in used][:n]


def get(vid: int, out: Path) -> Path:
    if vid in used_ids():
        raise SystemExit(f"Pixabay {vid} is already used by a post")
    h = _get(f"https://pixabay.com/api/videos/?key={key()}&id={vid}")["hits"][0]
    v = h["videos"].get("large") or h["videos"]["medium"]
    out.parent.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(urllib.request.Request(v["url"], headers=UA), timeout=300) as r:
        out.write_bytes(r.read())
    ledger = out.parent / "pixabay.json"
    names = json.loads(ledger.read_text()) if ledger.exists() else {}
    names[out.name] = vid
    ledger.write_text(json.dumps(names, indent=1))
    return out


if __name__ == "__main__":
    a = sys.argv[1:]
    if a[:1] == ["search"] and len(a) >= 2:
        for h in search(a[1], int(a[2]) if len(a) > 2 else 20):
            v = h["videos"].get("large") or {}
            print(f'{h["id"]}\t{h["duration"]}s\t{v.get("width")}x{v.get("height")}\t{h["tags"]}\t{h["pageURL"]}')
    elif a[:1] == ["get"] and len(a) == 3:
        print(get(int(a[1]), Path(a[2])))
    else:
        print(__doc__)
        sys.exit(2)
