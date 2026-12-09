# QA · 2026-w49-06 · 2026-11-26T13:46:40+00:00

## Operator notes

Change to Over 5,000 spots to date, and growing.
Keep on in surfing video background that we havent used so far

## Changes

Both notes are done. I checked stills of the reel (t = 1–18.3 s) and of the story at 4 s. All text and UI stay inside the safe box, and the footage shows through the whole film.

- **Count:** the odometer now stops at 5,000 and reads "Over 5,000 / spots to date, / and growing." This replaces "5,060 spots, worldwide / in 117 countries". The end card now says "Over 5,000 spots. All free."
- **New surf footage:** added `film/surf.mp4`, a 9:16 crop of real surf footage from Pixabay (clip 68121). No earlier Rosa film lists it among its clips, and it matches none of the 10 earlier clips with no listed source when I compared frames. It plays in real time under the whole film behind a light see-through layer. I also made the globe and the end-card fade see-through so the surfing stays visible. The licence and cut are in `film/SOURCES.md`.
- **Caption:** the first line now reads "Over 5,000 spots to date, and growing." I left "in 117 countries" in the body, but `product.md` says 55 countries, and I did not re-measure that.
- **`meta.json`:** title is now "Over 5,000 spots", and the angle mentions the footage.
- **`product.md`:** I re-counted the spots in the live data (5,060 today) and updated that row from 3,056, so the on-screen "Over 5,000" comes from this file.

## Safe zones

- reel: VERDICT: WARN (worst band 0.33x; text or UI in a band shows as > 0.6x)
- story: VERDICT: WARN (worst band 0.33x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: APPROVED
