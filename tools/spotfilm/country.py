"""Country or continent view for a map film: NASA Blue Marble, north up, the point in the centre.

    .venv/bin/python tools/spotfilm/country.py <lat> <lon> <width_km> <out_prefix> [px]

Writes <prefix>.jpg (px × px, default 2400) and <prefix>.json (source, centre, width, date). The box
is the one sat.py cuts (web mercator, width_km of ground at the point's latitude), so a film can
zoom from this picture into a sat.py one without a jump. Use it for the wide views (about 400 km
and up); sat.py is for the close ones.

Source: NASA Blue Marble Next Generation, served by NASA GIBS (WMS, EPSG:3857, no key). Standard
library only, so a film writer runs it with the repo's venv python.
"""

from __future__ import annotations

import json
import sys
import urllib.parse
import urllib.request
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from sat import bounds  # noqa: E402  (sat.py needs rasterio only inside fetch())

WMS = "https://gibs.earthdata.nasa.gov/wms/epsg3857/best/wms.cgi"
LAYER = "BlueMarble_NextGeneration"
SOURCE = "NASA Blue Marble Next Generation, GIBS WMS EPSG:3857"
PX, PX_MAX = 2400, 4096
TIMEOUT = 120


def url(lat: float, lon: float, width_km: float, px: int = PX) -> str:
    q = {"SERVICE": "WMS", "REQUEST": "GetMap", "VERSION": "1.3.0", "LAYERS": LAYER, "STYLES": "", "CRS": "EPSG:3857",
         "BBOX": ",".join(f"{x:.2f}" for x in bounds(lat, lon, width_km)), "WIDTH": px, "HEIGHT": px, "FORMAT": "image/jpeg"}
    return WMS + "?" + urllib.parse.urlencode(q)


def fetch(lat: float, lon: float, width_km: float, out: Path, px: int = PX, opener=urllib.request.urlopen) -> dict:
    if not (-85 <= lat <= 85 and -180 <= lon <= 180 and width_km > 0 and 256 <= px <= PX_MAX):
        raise ValueError(f"lat -85..85, lon -180..180, width_km above 0, px 256..{PX_MAX}")
    req = urllib.request.Request(url(lat, lon, width_km, px), headers={"User-Agent": "tachyon-pc/1"})
    with opener(req, timeout=TIMEOUT) as r:
        data = r.read()
    if data[:2] != b"\xff\xd8":   # a WMS error is XML with a 200
        raise RuntimeError(f"no picture from NASA GIBS: {data[:200].decode(errors='replace')}")
    out.parent.mkdir(parents=True, exist_ok=True)
    Path(f"{out}.jpg").write_bytes(data)   # the prefix as given: with_suffix would eat "a.b"
    info = {"source": SOURCE, "lat": lat, "lon": lon, "width_km": width_km, "px": px, "fetched": date.today().isoformat()}
    Path(f"{out}.json").write_text(json.dumps(info, indent=1) + "\n")
    return info


def main(argv: list[str]) -> int:
    if len(argv) not in (4, 5):
        print(__doc__.strip().splitlines()[2].strip(), file=sys.stderr)
        return 2
    lat, lon, width = float(argv[0]), float(argv[1]), float(argv[2])
    info = fetch(lat, lon, width, Path(argv[3]), int(argv[4]) if len(argv) == 5 else PX)
    print(f"{argv[3]}.jpg: {info['px']} px, {width:g} km wide, centred {lat},{lon} ({SOURCE})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
