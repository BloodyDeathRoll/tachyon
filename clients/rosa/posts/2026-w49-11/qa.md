# QA · 2026-w49-11 · 2026-11-26T15:52:01+00:00

## Operator notes

Fix the flashing of the screen at the very beginning

## Changes

Fixed the flash at the start of the reel. It was one frame about 0.03 s in where the satellite picture was only half drawn when the frame was captured. Before the fix, 2 of 3 test runs of the first 40 frames had that bright frame. After it, 5 of 5 were clean, and the still at 0.03 s looks right. As instructed, I did not render the video.

- `clients/rosa/posts/2026-w49-11/film/index.html`: each frame now waits until the page has finished drawing before it is captured.

## Safe zones

- reel: VERDICT: PASS (worst band 0.10x; text or UI in a band shows as > 0.6x)
- story: VERDICT: PASS (worst band 0.10x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: APPROVED
