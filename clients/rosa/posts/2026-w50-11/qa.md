# QA · 2026-w50-11 · 2026-12-05T13:21:08+00:00

## Operator notes

Show the satellite map instead of a graphical one

## Changes

The zoom into Mavericks (about 9.6–13 s) now lands on real satellite imagery instead of the app's graphical map. I checked still frames at 9.8, 11 and 13.2 s: the pin sits just off Pillar Point, and the pin text, flow line and rings are drawn over the satellite picture.

- **New image:** `film/sat-mavericks.jpg` is a Sentinel-2 photo from 2025-01-11, 48 km across, fetched with `tools/spotfilm/sat.py`. Its scene details are in `film/sat-mavericks.json`.
- **`film/index.html`:** the map beat now draws the satellite image at the old map's scale, with Mavericks at its centre. The old map's covering of the app's buttons and its bottom fade are removed.
- **`caption.txt`:** added "Satellite: contains modified Copernicus Sentinel data 2025." The Sentinel licence asks for that line wherever the image is shown to the public.

## Safe zones

- reel: VERDICT: FAIL (worst band 0.90x; text or UI in a band shows as > 0.6x)
- story: VERDICT: FAIL (worst band 0.91x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: NEEDS_REVISION
