# QA · 2026-w49-04 · 2026-11-26T11:21:26+00:00

## Operator notes

The concept is genius, the voice over is perfect, but the visuals need tuning:
for the entire beginning: 0-0:15 - we need footage of a flat ocean, or tiny waves with people sitting on their surfborads, or both. A soon as we switch to the once surfer that evovled - we should see it pumping: big clean waves, surfers at their peak.
Also, when you should the app do not artificially cut it off. Show the texts over the app and show the entire screen (if its cut off becasue it doesnt fit the viewporet its fine, just dont show a floating half device)

## Changes

All three notes are done. I checked them on stills; no video rendered and nothing committed. The voice-over script is unchanged.

- **0–14 s:** five new Pixabay clips (`c1`–`c5`): a flat ocean at dawn, a lineup of surfers on dead-flat water, people sitting in tiny waves, surfers sitting on their boards from above, and one surfer standing in tiny waves.
- **14.1 s onward:** "But one surfer has evolved" now plays over the big-wave drop from the existing `f2`. A new clip `c6` of a surfer riding a clean wave plays under "when to show up" and the end card.
- **App:** a new real capture of the full Cro Cro page (`spot-crocro-scroll.png`, also in `engines/remotion/public/captures`). The fixed bottom nav was hidden for the capture because it lands mid-page in a full-page shot. It now fills the screen with no device frame or cinema bars, scrolls to the 09:00 best session and highlights it inside the safe box. Captions sit over it on a dark box.
- **Lineup clip:** cropped so the line of boards sits above the species label instead of behind it.
- **`film/SOURCES.md`:** added, with the Pixabay page and cut for each new clip.

## Safe zones

- reel: VERDICT: FAIL (worst band 0.64x; text or UI in a band shows as > 0.6x)
- story: VERDICT: FAIL (worst band 0.64x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: NEEDS_REVISION
