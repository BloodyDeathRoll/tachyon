# QA · 2026-w49-15 · 2026-11-26T13:24:47+00:00

## Operator notes

Add a video of a busy airport as background for the graphics on 0:00-0:10

## Changes

Real footage of a busy airport now plays behind the board from 0:00 to 0:10, then fades out. I checked stills at 0, 0.5, 4.5, 8, 9.8 and 10.3 s, all reel variant.

- `film/airport.mp4`: new 11 s vertical cut of Pixabay clip 30871, the Bangkok Don Mueang check-in hall (by Expatsiam, Pixabay Content License, uploaded in 2020, real camera footage).
- `film/index.html`: the video sits behind the board, darkened and tinted, kept in step with each frame, and fades out 9.4–10.0 s.
- `film/index.html`: the board's backing panel is now 62% opaque instead of 92%, so the airport shows through the board.
- `clients/rosa/assets/footage/`: saved the original clip and added it to `SOURCES.md`.

A Thai/English "Car Park P2" sign from the footage shows, dimmed, just under the board.

## Safe zones

- reel: VERDICT: PASS (worst band 0.23x; text or UI in a band shows as > 0.6x)
- story: VERDICT: PASS (worst band 0.23x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: APPROVED
