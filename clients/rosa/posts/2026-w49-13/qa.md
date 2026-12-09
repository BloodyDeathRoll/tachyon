# QA · 2026-w49-13 · 2026-11-25T16:53:07+00:00

## Operator notes

The titles get cut off everytime we have a y,p, g etc.
The video flickers when the first title animates in, this needs fixing.

## Changes

Both notes are fixed in `clients/rosa/posts/2026-w49-13/film/index.html`. I checked them on still frames and frame-by-frame runs; the video itself has not been rendered.

- **Cut-off letters:** each title line now has room below the text, so the bottoms of y, p and g show in full. Line spacing is unchanged.
- **Flicker on the first title:** for the first half-second the title was cut off partway across (it ended after "d'I"), then suddenly appeared in full. Removing one CSS setting (`will-change`) on the title text fixed it. The title now fades in smoothly, and the later titles at 6.4s, 10.8s and 15s show no jumps either.

## Safe zones

- reel: VERDICT: WARN (worst band 0.31x; text or UI in a band shows as > 0.6x)
- story: VERDICT: WARN (worst band 0.32x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: APPROVED
