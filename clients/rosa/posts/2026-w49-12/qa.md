# QA · 2026-w49-12 · 2026-11-26T15:20:12+00:00

## Operator notes

from 0:10 onwards, insert a video/videos of an ocean swimmer

## Changes

From 0:10 to the end, the reel now shows real ocean-swimmer footage (Pixabay, not AI). I checked stills from 9 s to 16.8 s; nothing rendered, nothing committed.

- `film/swim.mp4`: new 7.6 s vertical clip, three shots: an aerial of a swimmer doing front crawl, a swimmer at sunset, then the aerial again. Cut from Pixabay clips 221724 and 138711.
- `film/index.html`: the swimmer video fades in at 10.0 s and stays to the end. The forecast card now leaves at 11.4 s instead of 13.9 s, so it gets about 2.5 s less screen time.
- `film/index.html`: added a dark band at the top so "Mondello, Sicily" stays readable over the bright sunset sky.
- `film/index.html`: the end card switched from light to dark so the swimmer stays visible behind it.
- `clients/rosa/assets/footage/`: copied in both source clips and added them to `SOURCES.md` with page links, authors and the exact cuts.

## Safe zones

- reel: VERDICT: WARN (worst band 0.48x; text or UI in a band shows as > 0.6x)
- story: VERDICT: WARN (worst band 0.49x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: APPROVED
