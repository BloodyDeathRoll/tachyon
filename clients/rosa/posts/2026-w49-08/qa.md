# QA · 2026-w49-08 · 2026-11-26T14:33:04+00:00

## Operator notes

Sam says: Is it even any good?
add a second line to their msg: "Checking Rosa"
Then show Manu Bay card. Use the actuasl map of the card instead of Rosa's sepia cover. 
The plane graphics and path makes no sense. They are not flying to the spot. Replace it with a shaking bouncing alarm clock, and replace the background from 0:10 onward to an ocean wave video that we havent used so far.
Instead of "Everyone sees the same forecast", write "Rosa lets you know."
On the mobile devices, also replace the brown sepia dancer image with the map image of the spot

## Changes

I made all six of the operator's notes. I didn't render the full video or commit, as asked. I checked stills at 3, 4.5, 6, 8.5, 9.3, 10, 10.4, 12.8 and 16.5 s.

- **Sam's message:** now reads "Is it even any good?" with a second line, "Checking Rosa".
- **Manu Bay card:** the sepia cover is replaced by the card's real satellite map, a screenshot of the Manu Bay card on the live rosa.surf map (`film/manu-map.jpg`).
- **Plane:** the plane and its path are gone. An alarm clock now drops in, rings, shakes and bounces from 9.5 to 11.3 s, with its hands set to 06:00, the best-session time.
- **Background from 0:10:** new Pixabay clip 78539 (aerial waves breaking, not used before) is now `film/waves.mp4`. The clip is only 6 s, so I slowed it to 8 s to cover 0:10 to the end.
- **Text over the footage:** "Rosa lets you know." and the end card are now white over a dark blue tint so they stay readable on the video.
- **Line:** "Everyone sees the same forecast" now reads "Rosa lets you know."
- **Phones:** the three phone screens show the Manu Bay map instead of the sepia dancer.
- **Extra fix:** chat bubbles no longer show through the top of the chat header (`#chat` fade mask).
- **Records:** updated the `angle` in `meta.json`, added `film/SOURCES.md`, and added the clip to `clients/rosa/assets/footage/SOURCES.md`.

The post caption still says the crew "sees the same forecast"; I left it because no note covered the caption. I didn't check the story variant.

## Safe zones

- reel: VERDICT: FAIL (worst band 0.81x; text or UI in a band shows as > 0.6x)
- story: VERDICT: FAIL (worst band 0.80x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: NEEDS_REVISION
