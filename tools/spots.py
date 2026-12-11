"""The app's own spot list, for a plan or a film that names a spot: is it in the app, where is its
page, where is it on the map, how is it today, and did a post already use it.

    .venv/bin/python tools/spots.py <client> pumping [country or region]   # the spots a spot film may be about
    .venv/bin/python tools/spots.py <client> find <words>                   # in the name, town, region or country
    .venv/bin/python tools/spots.py <client> near <lat> <lon> [km]          # the listed spots around a point (100 km)

`pumping` lists only spots that no post has used and that the app rates for the client's surfers
(Rosa: intermediate to expert, never pro-only): the operator's rule for every spot film (2026-12-11:
"choose spots you haven't used before that are pumping right now for intermediates and experts").
"Pumping right now" is the spot's high season this week, not today's rating (operator, same day): the
app holds no season, so the list only orders by today's rating and whoever picks from it checks the
season against a source. At most 3 per country, best first; add a country or region for more there.

One line per spot: id | name, town, region, country | lat,lon | today's rating, wave height | level |
/spot/<id> | new, or the post that used it. A spot that is not listed has no page in the app: never
plan or film it. A town is not a spot: "find midigama" lists the breaks of Midigama, each with its own page.

The list is the live app's data (DATA below), kept an hour in ~/.cache/tachyon; a spot's level comes
from its own record, kept a month. Standard library only.
"""

from __future__ import annotations

import json
import math
import sys
import time
import unicodedata
import urllib.request
from pathlib import Path

DATA = {"rosa": "https://rosa-data-opal.vercel.app/data"}   # index.json (clients/rosa/product.md: the spot count's source), spots/<id>.json
INDEX = {c: f"{u}/index.json" for c, u in DATA.items()}
KEEP = 3600
LEVEL_KEEP = 30 * 24 * 3600
FIND_MAX, NEAR_MAX, NEAR_KM = 40, 25, 100.0
CACHE = Path.home() / ".cache" / "tachyon"
ROOT = Path(__file__).resolve().parent.parent
LEVELS = ("beginner", "intermediate", "expert", "pro")   # the app's scale: a spot's level is a range on it
AUDIENCE = {"rosa": (1, 2)}   # who the videos are for: intermediates, with experts on top, never the pros (operator, w50-01)
PUMPING_MAX, PER_COUNTRY, LOOK_AT = 24, 3, 120
POST_TEXTS = ("caption.txt", "brief.md", "meta.json")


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


def posts_text(client: str, root: Path = ROOT) -> dict[str, str]:
    """{slot: its caption, brief and meta, folded}: what every post so far said, to tell a used spot."""
    out = {}
    for sd in sorted((root / "clients" / client / "posts").glob("*")):
        t = " ".join(p.read_text(errors="ignore") for p in (sd / n for n in POST_TEXTS) if p.exists())
        if t:
            out[sd.name] = f" {fold(t)} "
    return out


def used_in(sid: str, s: dict, texts: dict[str, str]) -> str | None:
    """The first post that names this spot (its name without the bracket, as whole words), or None.
    A spot that shares its name with a used one counts as used: better one spot too few than a repeat."""
    name = fold(str(s.get("name") or sid).split("(")[0]) or fold(sid)
    return next((slot for slot, t in texts.items() if f" {name} " in t), None)


def level_of(client: str, sid: str, opener=urllib.request.urlopen, now: float | None = None) -> list[int] | None:
    """The spot's level range on LEVELS ([1, 2] = intermediate to expert) from its own record, or None
    when the app holds none. Kept LEVEL_KEEP: a level is a fact about the break, not about today."""
    now = now or time.time()
    f = CACHE / f"levels-{client}.json"
    try:
        kept = json.loads(f.read_text()) if f.exists() else {}
    except ValueError:
        kept = {}
    hit = kept.get(sid)
    if hit and now - hit["at"] < LEVEL_KEEP:
        return hit["range"]
    req = urllib.request.Request(f"{DATA[client]}/spots/{sid}.json", headers={"User-Agent": "tachyon-pc/1"})
    with opener(req, timeout=60) as r:
        rng = ((json.loads(r.read()).get("spot") or {}).get("level") or {}).get("range")
    rng = [int(rng[0]), int(rng[1])] if isinstance(rng, list) and len(rng) == 2 else None
    kept[sid] = {"at": now, "range": rng}
    CACHE.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(kept))
    return rng


def fits(rng: list[int] | None, audience: tuple[int, int]) -> bool:
    """A spot the audience can surf: its level starts where they start and does not run past them."""
    return bool(rng) and rng[0] == audience[0] and rng[1] <= audience[1]


def level_text(rng: list[int] | None) -> str:
    if not rng:
        return "level ?"
    return LEVELS[rng[0]] if rng[0] == rng[1] else f"{LEVELS[rng[0]]} to {LEVELS[rng[1]]}"


def pumping(client: str, spots: dict[str, dict], texts: dict[str, str], words: str = "", level=None) -> list[tuple[str, dict, list[int]]]:
    """Spots a spot film may be about: used by no post, of the audience's level. Best rated today
    first (the order only: the season decides, and the app holds none), PER_COUNTRY a country unless
    `words` narrows the list to a place. `level`: level_of, for the tests."""
    level = level or (lambda sid: level_of(client, sid))
    pool = dict(find(spots, words)) if words.strip() else spots
    hot = sorted(((s.get("rating") or 0, sid) for sid, s in pool.items()), reverse=True)
    out, per, looked = [], {}, 0
    for _, sid in hot:
        s = pool[sid]
        country = str(s.get("country") or "")
        if len(out) >= PUMPING_MAX or looked >= LOOK_AT:
            break
        if (not words.strip() and per.get(country, 0) >= PER_COUNTRY) or used_in(sid, s, texts):
            continue
        looked += 1   # one request each: the level is not in the index
        try:
            rng = level(sid)
        except (OSError, ValueError):
            continue
        if fits(rng, AUDIENCE[client]):
            out.append((sid, s, rng))
            per[country] = per.get(country, 0) + 1
    return out


def line(sid: str, s: dict, d: float | None = None, used: str | None = "", rng: list[int] | None = None) -> str:
    """`used`: the post that used the spot, None for a new one, "" when not looked up."""
    place = ", ".join(dict.fromkeys(str(s[k]) for k in ("name", "town", "region", "country") if s.get(k)))
    today = f"today {s['bucket']} {s['rating']}" if s.get("bucket") and s.get("rating") is not None else "today ?"
    h = s.get("h")
    if isinstance(h, list) and len(h) == 2:
        today += f", {h[0]:g}-{h[1]:g} m"
    return (f"{sid} | {place} | {s.get('lat')},{s.get('lon')} | {today}" + (f" | {level_text(rng)}" if rng else "") + f" | /spot/{sid}"
            + ("" if used == "" else f" | used in {used}" if used else " | new") + (f" | {d:.0f} km" if d is not None else ""))


def main(argv: list[str]) -> int:
    usage = "usage: tools/spots.py <client> pumping [country or region] | find <words> | near <lat> <lon> [km]"
    if len(argv) < 2 or argv[1] not in ("find", "near", "pumping") or (argv[1] != "pumping" and len(argv) < 3):
        print(usage, file=sys.stderr)
        return 2
    client = argv[0]
    spots = load(client)
    texts = posts_text(client)
    if argv[1] == "pumping":
        words = " ".join(argv[2:])
        hits = pumping(client, spots, texts, words)
        if not hits:
            print(f"no unused spot for {level_text(list(AUDIENCE[client]))} surfers" + (f' in "{words}": try another place' if words else ""))
            return 0
        for sid, s, rng in hits:
            print(line(sid, s, used=None, rng=rng))
        return 0
    if argv[1] == "find":
        words = " ".join(argv[2:])
        hits = find(spots, words)
        if not hits:
            print(f'no spot matches "{words}": it has no page in the app. Try the town or the country, or `near <lat> <lon>`.')
            return 0
        for sid, s in hits[:FIND_MAX]:
            print(line(sid, s, used=used_in(sid, s, texts)))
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
        print(line(sid, s, d, used=used_in(sid, s, texts)))
    if len(hits) > NEAR_MAX:
        print(f"... {len(hits) - NEAR_MAX} more within {within:g} km")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
