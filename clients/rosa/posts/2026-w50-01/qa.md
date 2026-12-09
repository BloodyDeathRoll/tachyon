# QA · 2026-w50-01 · 2026-12-02T22:54:58+00:00

## Operator notes

VO says RAZA instead of Rosa. Fix. Also there is static noise at the end of the V.O that does NOT belong there.
You keep using the same music. You have instagram connected, use a track we havent used before.
Use and actual map image not just a graphical representation

## Changes

- **VO "Rosa"**: Gemini read the phonetic spelling "Roza" as "RAH-za"; it now gets the real name plus a "ROH-zah" note (`spine/voice.py`, `clients/rosa/brand.md`). New single take recorded, same script and voice, heard back as "Rosa".
- **VO end static**: it was Gemini's C2PA metadata block being played as audio; `spine/voice.py` now cuts it off, and the new take ends in silence.
- **VO checker**: `tools/vo_check.py` now refuses a take where the brand name is not heard or where there is sound after the last word; it rejects the old take and passes the new one.
- **Music**: Instagram track "In A Pickle (Instrumental)" by Neko Fuzz (`ig:5996085227156818`), not used in any post or in trash; set in `meta.json`, song saved as `ig-track.m4a`. A dry-run mix on a copy hears the VO back word for word.
- **Map**: the recoloured app map is replaced by a real Sentinel-2 satellite picture of Cape Byron (`film/sat-the-pass.jpg`, 2026-07-13). The swell line, crests (water only), the app's own pin and the labels are re-placed on it, all inside the safe box in reel and story.
- **Imagery notice**: `meta.json` gets `imagery_notice` "Contains modified Copernicus Sentinel data 2026", as on the W49 map films.
- **Label timing**: the "Cape Byron" label now appears at 5.4 s, when the voice says "cape".

Facts you should know:
- The take was recorded on `gemini-3.8-flash-tts` (same Gacrux voice) because the lite model ran out of free quota; my first cut attempt missed the block and burned 5 takes. `meta.json` still names the lite model.
- The full-screen app frames (about 8.7–12 s) still sit outside the safe box, unchanged from the last cut, so the safe-zone check will likely fail again.
- Two tests fail with or without my changes: `test_tracks.py::test_ig_song_searches_again_when_the_cached_link_expired` and `test_higgs.py::test_check_catches_bad_scripts`.

## Safe zones

- reel: VERDICT: FAIL (worst band 0.96x; text or UI in a band shows as > 0.6x)
- story: VERDICT: FAIL (worst band 0.98x; text or UI in a band shows as > 0.6x)
- reel spec: VERDICT: PASS
- story spec: VERDICT: PASS

VERDICT: NEEDS_REVISION
