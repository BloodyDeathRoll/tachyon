# QA · 2026-w49-09 · 2026-11-26T12:46:44+00:00

## Operator notes

The video is flashing at the very beginning showing a square of the map highlighted for a split second. Remove this flash

## Changes

I fixed the flash: the film now waits half a second for the map to finish drawing on each of the first 6 frames (`film/index.html:333`). In 12 test runs of the opening frames it never showed up; before the fix it showed in about 6 of every 10. The full video wasn't re-rendered.

- **Cause:** at frame 2 (0.03 s), the renderer captured the map while it was still drawing it, so a square without the dark shading showed. I scanned the current reel and story for other one-frame flashes; frame 2 of the reel was the only one.
- **Change:** `film/index.html:333`. The wait only applies for the first 0.1 s, so a full render takes about 3 s longer. The shot, text and voice-over are unchanged.

## Safe zones

- reel: VERDICT: PASS (worst band 0.03x; text or UI in a band shows as > 0.6x)
- story: VERDICT: PASS (worst band 0.03x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: APPROVED
