"""The app's own spot list, for a plan or a film that names a spot: is it in the app, where is its
page, where is it on the map, how is it today.

    .venv/bin/python tools/spots.py <client> find <words>              # in the name, town, region or country
    .venv/bin/python tools/spots.py <client> near <lat> <lon> [km]     # the listed spots around a point (100 km)

One line per spot: id | name, town, region, country | lat,lon | today's rating | /spot/<id>.
A spot that is not listed has no page in the app: never plan or film it, pick a listed one. A town
is not a spot: "find midigama" lists the breaks of Midigama, each with its own page.

The list is the live app's index (INDEX below), kept an hour in ~/.cache/tachyon. Standard library only.
"""

from __future__ import annotations

import json
import math
import sys
import time
import unicodedata
import urllib.request
from pathlib import Path

INDEX = {"rosa": "https://rosa-data-opal.vercel.app/data/index.json"}   # clients/rosa/product.md: the spot count's source
KEEP = 3600
FIND_MAX, NEAR_MAX, NEAR_KM = 40, 25, 100.0
CACHE = Path.home() / ".cache" / "tachyon"


def load(client: str, opener=urllib.request.urlopen, now: float | None = None) -> dict[str, dict]:
    """{id: {name, town, region, country, lat, lon, rating, bucket, ...}} from the live index."""
    if client not in INDEX:
        raise KeyError(f"no spot list for {client}")
    now = now or time.time()
    f = CACHE / f"spots-{client}.json"
    if f.exists() and now - f.stat().st_mtime < KEEP:
        try:
            return json.loads(f.read_text())["spots"]
        except (ValueError, KeyError):
            pass
    req = urllib.request.Request(INDEX[client], headers={"User-Agent": "tachyon-pc/1"})
    with opener(req, timeout=60) as r:
        data = r.read()
    spots = json.loads(data)["spots"]
    CACHE.mkdir(parents=True, exist_ok=True)
    f.write_bytes(data)
    return spots


def fold(s: str) -> str:
    """Lower case, no accents, letters and digits only: "Hossegor (La Gravière)" finds on "graviere"."""
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()
    return " ".join("".join(c if c.isalnum() else " " for c in s).split())


def find(spots: dict[str, dict], words: str) -> list[tuple[str, dict]]:
    """Spots with every word in their id, name, town, region or country; name matches first."""
    ws = fold(words).split()
    if not ws:
        return []
    hits = []
    for sid, s in spots.items():
        hay = fold(" ".join(str(s.get(k) or "") for k in ("name", "town", "region", "country")) + " " + sid)
        if all(w in hay for w in ws):
            in_name = all(w in fold(str(s.get("name") or "") + " " + sid) for w in ws)
            hits.append((not in_name, str(s.get("name") or sid), sid, s))
    return [(sid, s) for _, _, sid, s in sorted(hits, key=lambda h: h[:3])]


def km(a_lat: float, a_lon: float, b_lat: float, b_lon: float) -> float:
    p, q = math.radians(a_lat), math.radians(b_lat)
    h = math.sin((q - p) / 2) ** 2 + math.cos(p) * math.cos(q) * math.sin(math.radians(b_lon - a_lon) / 2) ** 2
    return 2 * 6371.0 * math.asin(math.sqrt(h))


def near(spots: dict[str, dict], lat: float, lon: float, within: float = NEAR_KM) -> list[tuple[str, dict, float]]:
    """Spots within `within` km of the point, nearest first."""
    out = []
    for sid, s in spots.items():
        if isinstance(s.get("lat"), (int, float)) and isinstance(s.get("lon"), (int, float)):
            d = km(lat, lon, s["lat"], s["lon"])
            if d <= within:
                out.append((sid, s, d))
    return sorted(out, key=lambda x: x[2])


def line(sid: str, s: dict, d: float | None = None) -> str:
    place = ", ".join(dict.fromkeys(str(s[k]) for k in ("name", "town", "region", "country") if s.get(k)))
    today = f"today {s['bucket']} {s['rating']}" if s.get("bucket") and s.get("rating") is not None else "today ?"
    return f"{sid} | {place} | {s.get('lat')},{s.get('lon')} | {today} | /spot/{sid}" + (f" | {d:.0f} km" if d is not None else "")


def main(argv: list[str]) -> int:
    usage = "usage: tools/spots.py <client> find <words> | near <lat> <lon> [km]"
    if len(argv) < 3 or argv[1] not in ("find", "near"):
        print(usage, file=sys.stderr)
        return 2
    spots = load(argv[0])
    if argv[1] == "find":
        words = " ".join(argv[2:])
        hits = find(spots, words)
        if not hits:
            print(f'no spot matches "{words}": it has no page in the app. Try the town or the country, or `near <lat> <lon>`.')
            return 0
        for sid, s in hits[:FIND_MAX]:
            print(line(sid, s))
        if len(hits) > FIND_MAX:
            print(f"... {len(hits) - FIND_MAX} more: add a word")
        return 0
    if len(argv) not in (4, 5):
        print(usage, file=sys.stderr)
        return 2
    within = float(argv[4]) if len(argv) == 5 else NEAR_KM
    hits = near(spots, float(argv[2]), float(argv[3]), within)
    if not hits:
        print(f"no listed spot within {within:g} km: ask for a wider circle")
        return 0
    for sid, s, d in hits[:NEAR_MAX]:
        print(line(sid, s, d))
    if len(hits) > NEAR_MAX:
        print(f"... {len(hits) - NEAR_MAX} more within {within:g} km")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
