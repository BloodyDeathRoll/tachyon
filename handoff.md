# Session Handoff — 2026-11-30

## Goal
The user said "link taps are not registering" on the Overview. In the end they asked to remove the Link taps tile from the Overview.

## Current State
- PR #89 (`51bb3f2`) is merged to main and its branch deleted. It was deployed to the `tachyon` Worker at about 00:30 Israel time on 2026-11-30, Version ID `d02b3c50-43f5-427e-8804-bd02845779e8`.
- The Overview's Performance card now shows Views, Reached and Followers. The 3 tiles fill the row. This was checked in Firefox and then Chrome against the local harness (`deploy/worker/test/serve.mjs`). The live page was not opened, because it needs sign-in.
- `profile_links_taps` is still fetched and stored (`deploy/worker/src/insights.ts:20` ACCOUNT_METRICS, `spine/measure/insights.py:34`). It is unused now. The user did not ask to remove it.
- The worktree is on a detached `origin/main` (`51bb3f2`).
- Python suite: 3 failures, and main has the same 3 (pre-existing, not from this work): `test_dashboard.py::test_calendar_places_video_in_its_slot`, `test_dashboard.py::test_rewritten_voiceover_is_recorded_again` and `test_remote_db.py::test_local_journal_outcome_is_write_once`. `tests/test_render_settled.py` needs `playwright`, which is not installed. Worker: 107/107 pass.

## Active Files
- `deploy/worker/src/pages/overview.ts`: `accountStats()` no longer has the Link taps tile.
- `spine/review/app.py`: the Link taps tile is removed from the overview. `.perf .stats` is now `grid-template-columns:none;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr)`, one column per tile, so Insights keeps its 4.
- `deploy/worker/src/pages/ui.gen.ts`: regenerated with `python3 -m spine.review.export_ui`.
- Memory, new: `client-links-stay-client-domain.md`, `no-bug-report-suggestions.md`.
- `~/.claude/settings.json`: `"feedbackDrafts": "off"` and `permissions.deny: ["SendFeedback"]`. Backup is at `~/.claude/settings.json.bak-feedback`.

## Changes Made This Session
1. Diagnosis: Meta's docs (https://developers.facebook.com/docs/instagram-platform/api-reference/instagram-user/insights) define `profile_links_taps` as "taps on your business address, call button, email button and text button". The Graph API has no metric for bio-link taps. In D1, all 28 daily rows and the 7d row had `profile_links_taps = 0`.
2. Built a Worker redirect `/l/<client>` that logged each tap to D1 (PR #88). The user rejected it because it meant putting a Tachyon URL in Rosa's bio. PR #88 is closed and its branch deleted. Nothing from it was merged, deployed or migrated.
3. Deleted all 8 unsent feedback drafts in `~/.claude/feedback/drafts/` and turned feedback drafts off, because the user never wants bug-report or feedback suggestions.
4. PR #89: removed the tile. The Claude review was clean on the final commit, and the audit changed no code. The user approved the merge and deploy for #89 only, on 2026-11-30. That approval is history, not standing.

## Failed Attempts
- PR #88 put a Tachyon redirect in the client's bio link. Never route a client's public link through a Tachyon domain. Rosa's bio stays `https://rosa.surf/ig`.
- The option text for #88 did not say the bio would change, and the user was angry. Every option must state any change the public will see.
- A SendFeedback draft made the user angry ("DONT EVER SUGGEST BUG REPORTS"). The tool is now denied.
- Snap Firefox headless screenshots fail with `/tmp` or hidden `~/.cache` paths ("Could not find profile folder" / "already running"). It works with a non-hidden dir under `~` and `/snap/bin/firefox --headless --no-remote --profile <dir> --screenshot <png> file://<html>`.
- `wrangler d1 execute --remote` needs `CLOUDFLARE_ACCOUNT_ID`. Get it from `GET https://api.cloudflare.com/client/v4/accounts` with the `.env.local` token. The scratchpad copy is gone next session.

## Next Step
1. Not done, carried from the 2026-11-29 handoff and unverified this session: confirm each live video still gets one hourly row. From `~/Projects/tachyon/deploy/worker`, with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` exported:
   ```
   npx wrangler d1 execute tachyon --remote --json --command "SELECT window, count(DISTINCT post_id) FROM metric_snapshots WHERE client='rosa' AND source='ig_media' AND window LIKE 'h:%' GROUP BY window ORDER BY window DESC LIMIT 4"
   ```
   Expect about 52 per full hour.
2. Check that D1 daily reads stay inside the free tier.
3. Optional, ask first: stop fetching `profile_links_taps`. Bio-link taps could be counted inside Rosa's own redirect (`~/Projects/rosa/web/edge/ig.js`) with the bio unchanged. That is the user's call; never suggest a Tachyon URL.
