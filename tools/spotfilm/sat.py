"""Satellite picture of a surf spot for a map film: one low-cloud Sentinel-2 L2A pass, north up.

    /home/shahar/.cache/tachyon-sat/venv/bin/python tools/spotfilm/sat.py <lat> <lon> <width_km> <out_prefix> [px]

Writes <prefix>.jpg (true colour, px × px, the point in the centre), <prefix>-sea.png (white where
there is water, the alpha of the swell lines) and <prefix>.json (scene id, date, metres per pixel).

Source: Copernicus Sentinel-2 L2A cloud-optimised GeoTIFFs, the same passes on two public hosts
(SOURCES, no key): Microsoft's Planetary Computer first, Earth Search on AWS when that one fails or
crawls. Licence: free, commercial use included; the legal notice asks for the line
"Contains modified Copernicus Sentinel data <year>" wherever the picture is shown to the public.
Needs rasterio (not a spine dependency: pip install rasterio).
"""

from __future__ import annotations

import json
import math
import sys
import urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

# The same Sentinel-2 L2A passes on two hosts. One host alone stalled the films: on 2026-12-12 the AWS
# bucket served this PC at 20 KB/s for a while (another host gave 7 MB/s the same minute) and a 60 km
# picture took 29 minutes, longer than a film is given to be written.
#   nir: the asset holding band 8.  token: where a read token for the files comes from (None: open).
#   raw: the files hold ESA's own numbers, 1000 higher than the reflectance since processing baseline
#        04.00; Earth Search took that offset out already (its "earthsearch:boa_offset_applied").
SOURCES = [
    {"name": "planetary-computer", "stac": "https://planetarycomputer.microsoft.com/api/stac/v1/search", "nir": "B08",
     "token": "https://planetarycomputer.microsoft.com/api/sas/v1/token/sentinel-2-l2a", "raw": True},
    {"name": "earth-search", "stac": "https://earth-search.aws.element84.com/v1/search", "nir": "nir", "token": None, "raw": False},
]
R = 6378137.0
TRIES = 8          # passes read before we settle for the best one
GAMMA = 0.74
FILL = 14          # further passes read only to fill what the best one does not cover
SCORE_PX = 384     # the passes are compared on a copy this wide; the chosen one is then read at full size
WORKERS = 8        # tiles downloaded at once
GDAL = {"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR",       # open the file only, no folder listing
        "GDAL_HTTP_LOW_SPEED_LIMIT": "30000", "GDAL_HTTP_LOW_SPEED_TIME": "15",   # under 30 KB/s for 15 s: give up, the next host is asked
        "GDAL_HTTP_CONNECTTIMEOUT": "20", "GDAL_HTTP_MAX_RETRY": "1"}


def bounds(lat: float, lon: float, width_km: float) -> tuple[float, float, float, float]:
    """Web-mercator box, width_km of ground wide, centred on the point."""
    mx, my = math.radians(lon) * R, math.log(math.tan(math.pi / 4 + math.radians(lat) / 2)) * R
    half = width_km * 500 / math.cos(math.radians(lat))
    return mx - half, my - half, mx + half, my + half


def passes(lat: float, lon: float, width_km: float, since: str = "2025-01-01", max_cloud: float = 30,
           stac: str = SOURCES[0]["stac"], opener=urllib.request.urlopen) -> list[list[dict]]:
    """Satellite passes over the box (all tiles of one pass together), least cloudy first."""
    dlat = width_km / 222.0
    dlon = dlat / math.cos(math.radians(lat))
    body = {"collections": ["sentinel-2-l2a"], "limit": 200,
            "bbox": [lon - dlon, lat - dlat, lon + dlon, lat + dlat],
            "datetime": f"{since}T00:00:00Z/..", "query": {"eo:cloud_cover": {"lt": max_cloud}}}
    req = urllib.request.Request(stac, json.dumps(body).encode(), {"Content-Type": "application/json"})
    by_pass = defaultdict(list)
    for f in json.load(opener(req, timeout=60))["features"]:
        p = f["properties"]
        by_pass[(p["datetime"][:10], str(p.get("platform")).lower())].append(f)   # "Sentinel-2C" on one host, "sentinel-2c" on the other
    return sorted(by_pass.values(), key=lambda fs: sum(f["properties"]["eo:cloud_cover"] for f in fs) / len(fs))


def overview_level(native_m: float, factors: list[int], want_m: float) -> int | None:
    """The coarsest overview of a file still at least as fine as the picture asks for (None: read full size)."""
    fine = [i for i, f in enumerate(factors) if native_m * f <= want_m]
    return max(fine, key=lambda i: factors[i]) if fine else None


def boa_offset(source: dict, f: dict) -> int:
    """What to take off a band's numbers to get reflectance × 10000: 1000 on a host with ESA's raw files, from baseline 04.00."""
    try:
        new = float(f["properties"].get("s2:processing_baseline") or 0) >= 4
    except ValueError:
        new = True
    return 1000 if source["raw"] and new else 0


def fetch(lat: float, lon: float, width_km: float, out: Path, px: int = 2160) -> dict:
    """The picture from the first host that gives it; a host that fails or crawls hands over to the next."""
    errors = []
    for source in SOURCES:
        try:
            return fetch_from(source, lat, lon, width_km, out, px)
        except Exception as e:   # no pass there, a refused request, a read given up as too slow
            errors.append(f"{source['name']}: {e}")
            print(f"sat: {errors[-1]}", file=sys.stderr)
    raise RuntimeError("no host gave the picture; " + "; ".join(errors))


def fetch_from(source: dict, lat: float, lon: float, width_km: float, out: Path, px: int = 2160) -> dict:
    import numpy as np
    import rasterio
    from PIL import Image, ImageFilter
    from rasterio.enums import Resampling
    from rasterio.vrt import WarpedVRT

    box = bounds(lat, lon, width_km)
    sign = ""
    if source["token"]:
        sign = "?" + json.load(urllib.request.urlopen(source["token"], timeout=60))["token"]

    def tile(f: dict, asset: str, bands: list[int], how, n: int):
        """One tile laid into the box, n × n pixels."""
        tr = rasterio.transform.from_bounds(*box, n, n)
        href = f["assets"][source["nir"] if asset == "nir" else asset]["href"] + sign
        with rasterio.Env(**GDAL):
            with rasterio.open(href) as src:
                level = overview_level(abs(src.transform.a), src.overviews(1), width_km * 1000 / n)
            # the file's own smaller copy when the picture is coarser than 10 m: the full-size read
            # downloaded most of a tile and took 1-4 minutes a tile (a 60 km picture took 29 minutes)
            with rasterio.open(href, **({} if level is None else {"overview_level": level})) as src, \
                    WarpedVRT(src, crs="EPSG:3857", resampling=how, transform=tr, width=n, height=n, src_nodata=0, nodata=0) as vrt:
                a = vrt.read(bands)   # 0 is "no picture here" on both hosts; only one of them says so in the file
        off = boa_offset(source, f) if asset == "nir" else 0
        return np.where(a == 0, 0, np.maximum(a.astype("int32") - off, 1)).astype(a.dtype) if off else a

    def read(many: list[list[dict]], asset: str, bands: list[int], how, n: int = px) -> list:
        """Each pass's tiles laid into the box. The tiles of all the passes download side by side:
        a read is mostly waiting on the server, and one after another a wide box took over 13 minutes."""
        with ThreadPoolExecutor(WORKERS) as pool:
            jobs = [[pool.submit(tile, f, asset, bands, how, n) for f in fs] for fs in many]
            out = []
            for js in jobs:
                acc = None
                for j in js:
                    a = j.result()
                    acc = a if acc is None else np.where(acc.sum(0, keepdims=True) == 0, a, acc)
                out.append(acc)
        return out

    ps = passes(lat, lon, width_km, stac=source["stac"])
    seen = []                                             # (score, pass), every pass we looked at
    smalls = read(ps[:TRIES], "visual", [1, 2, 3], Resampling.bilinear, min(px, SCORE_PX))   # cloud shows on a small copy
    for fs, small in zip(ps[:TRIES], smalls):
        empty = float((small.sum(0) == 0).mean())
        cloud = float((small.min(0) > 215).mean())        # white inside OUR box: cloud, glint, foam
        seen.append((empty * 10 + cloud, fs))
        if empty < 0.001 and cloud < 0.004:               # the least cloudy pass by the catalogue that is clean in our box
            break
    if not seen:
        raise RuntimeError(f"no Sentinel-2 pass under the cloud limit at {lat},{lon}")
    seen.sort(key=lambda x: x[0])
    fs = seen[0][1]
    rgb = read([fs], "visual", [1, 2, 3], Resampling.cubic)[0]   # only the chosen pass is read at full size
    nir = read([fs], "nir", [1], Resampling.bilinear)[0][0]
    used = {id(fs)}
    for ofs in [x[1] for x in seen[1:]] + ps[TRIES:TRIES + FILL]:   # a box wider than one orbit: fill the gap from other passes
        gap = rgb.sum(0) == 0
        if gap.mean() < 0.002:
            break
        if id(ofs) in used:
            continue
        used.add(id(ofs))
        rgb = np.where(gap, read([ofs], "visual", [1, 2, 3], Resampling.cubic)[0], rgb)
        nir = np.where(gap, read([ofs], "nir", [1], Resampling.bilinear)[0][0], nir)
    gap = rgb.sum(0) == 0
    water = (nir < 900) & ~gap
    if gap.any() and water.any():                         # still nothing there: open sea, painted the sea's own colour
        rgb = np.where(gap, np.median(rgb[:, water], axis=1).astype("uint8")[:, None, None], rgb)
        nir = np.where(gap, 0, nir)
    rgb = (255 * (rgb / 255.0) ** GAMMA).astype("uint8")  # the L2A picture is dark over land
    out.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(np.moveaxis(rgb, 0, 2)).save(f"{out}.jpg", quality=93)
    sea = Image.fromarray(((nir < 900) * 255).astype("uint8")).filter(ImageFilter.GaussianBlur(4))   # water is dark in near infrared
    alpha = Image.new("RGBA", sea.size, (255, 255, 255, 0))
    alpha.putalpha(sea)
    alpha.save(f"{out}-sea.png")
    p = fs[0]["properties"]
    meta = {"scene": [f["id"] for f in fs], "source": source["name"], "date": p["datetime"][:10], "lat": lat, "lon": lon,
            "width_km": width_km, "px": px, "m_per_px": width_km * 1000 / px,
            "notice": f"Contains modified Copernicus Sentinel data {p['datetime'][:4]}"}
    Path(f"{out}.json").write_text(json.dumps(meta, indent=1) + "\n")
    return meta


if __name__ == "__main__":
    a = sys.argv[1:]
    print(json.dumps(fetch(float(a[0]), float(a[1]), float(a[2]), Path(a[3]), int(a[4]) if len(a) > 4 else 2160)))
