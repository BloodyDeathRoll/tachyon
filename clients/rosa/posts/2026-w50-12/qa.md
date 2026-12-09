# QA · 2026-w50-12 · 2026-12-05T09:59:14+00:00

## Operator notes

Use new videos and new music. Stop using the same ones!!!

## Changes

The reel now has a new clip and a new track. Neither was in any earlier Rosa post. I checked stills at 0.5 s and 2.5 s: the new clip shows behind the hook text and the text reads clearly. Nothing rendered or committed.

- **Footage:** a new Pixabay aerial clip (339840) of a busy summer lineup with a surfer riding a wave, cut to `film/lineup.mp4`. It replaces `310248_large.mp4`, which I deleted.
- **Music:** a new Pixabay track, "Tropical House Paradise" by sunset-house-grooves (538758). It replaces "Upbeat Lounge", which three posts already used.
- **Library:** the track is added to `tracks.yaml`, and the clip and track are listed in the footage and music `SOURCES.md` files.
- **`meta.json`:** now points at the new track, with `audio_type` and the angle updated to match.
- **`brief.md` and `index.html`:** a description line in `brief.md` and a code comment in `index.html` now say "aerial lineup" instead of the old swell footage.

## Safe zones

- reel: VERDICT: FAIL (worst band 0.69x; text or UI in a band shows as > 0.6x)
- story: VERDICT: FAIL (worst band 0.71x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: NEEDS_REVISION
