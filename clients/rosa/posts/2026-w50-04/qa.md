# QA · 2026-w50-04 · 2026-12-04T10:10:41+00:00

## Operator notes

On 0:06 when the particle ball breaks into two smaller balls - it should break to 3 balls. Right now the third comes out of nowhere on 0:10 - all 3 balls should sit together since 0:06 and each on his turn fill a bar.
Also, ALWAYS state the country and not just the spot's name

## Changes

I made both changes and checked frames at 2s, 4.4s, 6s and 10.5s:

- `film/index.html`: the wind orb no longer swings in from off screen; all three orbs sit together in the bottom band from the split, and each fills its bar in turn.
- `film/index.html`: the hook now reads "La Gravière, / France, in three bars", and the page title includes France too.
- `caption.txt`: the first line is now "La Gravière, France, in three bars."
- `meta.json`: I updated `hook_formula` to include France and rewrote the `angle` text to match the three orbs sitting together.

## Safe zones

- reel: VERDICT: WARN (worst band 0.27x; text or UI in a band shows as > 0.6x)
- story: VERDICT: WARN (worst band 0.27x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: APPROVED
