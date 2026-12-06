# QA · 2026-w49-10 · 2026-11-26T14:59:54+00:00

## Operator notes

The concept: brilliant. The voice over: perfect except for the static at the end which you can just cut out.
Visuals needs work: Use a map image on a map graphic, but use the full viewport instead of the circle crop. Also, use our brand colors

## Changes

I made all three changes. I checked the trim with a transcription and looked at rendered stills. As asked, nothing was rendered to video or committed.

- **Voice-over:** cut `vo.wav` right after "It's free." (26.68 s → 26.22 s, short fade-out). The untouched take is saved as `.vo-untrimmed.wav` in the same folder.
- **Map image:** the circle crop is gone. The film now runs on a full-frame satellite map of the Mundaka river mouth (`film/map.jpg`), from the same imagery Rosa uses for its spot maps. It pushes in slowly on the wave.
- **Map graphic:** the swell lines, sandbar, the left, wind streaks, compass ring and labels sit on top of the map and move with it. A water mask (`film/sea.png`) keeps the swell lines on the water, so they don't cross land or run up the estuary.
- **Brand colours:** the map is recoloured in Rosa's palette (black and navy land, blue sea, cream sand), and the labels, wind chip, sand, foam and background now use only brand colours.

## Safe zones

- reel: VERDICT: FAIL (worst band 0.71x; text or UI in a band shows as > 0.6x)
- story: VERDICT: FAIL (worst band 0.71x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: NEEDS_REVISION
