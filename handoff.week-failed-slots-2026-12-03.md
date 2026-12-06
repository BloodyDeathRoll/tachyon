# Session Handoff — 2026-12-03

## Goal
Rosa's week 2026-W50 videos (12 of 14) sat at "In production" on the Tachyon dashboard since the night of
2026-12-02. Unstick them, and fix the dashboard so a video the week job could not make shows as Failed.

## Current State
- Cause (verified in `~/Projects/tachyon/clients/rosa/plans/2026-W50.json`): the week plan job made
  w50-01 and w50-02, then every `produce` for w50-03..14 failed at about 22:23 Israel time on 2026-12-02 with
  `claude failed: You've hit your 5-hour limit · resets 11:30pm (Asia/Jerusalem)`.
  The plan job itself ended `done`. The failures lived only in the PC's plan JSON, so the Worker dashboard
  had no per-slot job and showed BRIEFED/SCRIPTED = "In production" forever.
- Rerun: a background script on this PC re-makes the failed slots one at a time:
  `/tmp/claude-1000/-home-shahar--paradev-worktrees-rosa-all-weeks-videos-save-c064b47e/e9f32031-430f-4178-b47b-13d92627a4cb/scratchpad/rerun_w50.py`
  It logs to `rerun_w50.log` in the same folder.
  At handoff: w50-03 done (video.mp4 exists); w50-04 running; 05-14 not yet tried.
  It stops early if a "limit" error comes back and lists the rest as `not tried: usage limit` in the plan JSON.
  The script dies if the session or shell that started it ends. Check that it is still alive.
- Dashboard fix: PR #93 https://github.com/BloodyDeathRoll/tachyon/pull/93 on branch `fix/week-failed-slots`.
  Worktree: `~/.paradev/worktrees/tachyon/week-failed-slots`. It is NOT merged and NOT deployed.
  - The GitHub agent review on the final commit has no blockers.
  - My audit of that review changed no code. Its last nits were left on purpose:
    "Failed" shares the `need` colour, and `no brief` cannot happen because `write_item` writes `brief.md` before `produce`.
  - Ready to merge. Merging needs the user's explicit ask; it was not given.
- Tests: Worker `npm test` 108/108 and `tsc` clean.
  `tests/test_worker.py` passes 37/37.
  Full pytest: 3 failures, the same 3 as on clean `origin/main`:
  `test_calendar_places_video_in_its_slot`, `test_rewritten_voiceover_is_recorded_again`, `test_local_journal_outcome_is_write_once`.
- Checked in headless Firefox against a local Miniflare with a seeded failure. The card tag and the video page
  tag read "Failed", and the error card shows Re-run with "Makes it again from its brief." No Chrome check:
  tachyon memory says Firefox only.
- PR #93 does NOT mark W50's slots: that plan job's result predates the `failed` field. The rerun script is what fixes W50.

## Active Files
- `spine/worker.py`: a plan job's result adds `failed` (from `WK.status(client, week)`). `before()` handles a `produce` with `from_brief` (needs `brief.md`, stashes nothing).
- `spine/manual.py`: `_prompt(sd)` treats a missing `prompt.txt` as `""` (week slots have none).
- `deploy/worker/src/jobs.ts`: `weekFailed()` turns each slot in a done plan job's `result.failed` into a failed `produce` JobRow. Only while the post is BRIEFED/SCRIPTED and no newer non-failed plan of the same week exists. It carries the plan's id, so any later job wins. `addFailed()` merges it into `latestJobs` and `slotJobs`.
- `deploy/worker/src/pages/shell.ts`: `tagFor` returns `["Failed","need"]` for a failed produce on a BRIEFED/SCRIPTED row.
- `deploy/worker/src/pages/video.ts`: the header tag shows "Failed". The error card hint for `from_brief` reads "Makes it again from its brief."
- `deploy/worker/src/pages/overview.ts`: the Next week card counts failed videos apart from ready ones.
- `deploy/worker/test/pages.test.mjs`, `tests/test_worker.py`: new tests for the above.

## Changes Made This Session
1. Found the stuck videos: the higgs-hook Notion DB has no "In production" status. The label is Tachyon's (`deploy/worker/src/pages/shell.ts` TAG).
2. Started the W50 rerun with `W.produce` per failed slot, keeping the plan JSON's `done`/`failed` in step. Rerunning `week prepare` was rejected: it re-runs `write_item` and `produce` for 01/02, which would overwrite w50-01's revised cut.
3. The rerun uses the uncommitted `spine/voice.py` edits in `~/Projects/tachyon` (on branch higgs-film; another session's w50-01 fixes: Gemini "Rosa" pronunciation, C2PA static strip). Those edits are not mine and I left them alone.
4. PR #93: three commits. The review-round fixes were: a newer plan that *failed* no longer hides older failures; the test cleans up only its own plan rows; and a `json_valid` guard inside `json_each`, so a non-JSON result cannot 500 the overview.

## Failed Attempts
- First rerun launch failed with `ModuleNotFoundError: No module named 'spine'`. Running a script from the scratchpad needs `PYTHONPATH=$PWD` from `~/Projects/tachyon`.
- First design let an empty prompt run from the brief. That broke the existing `test_before_writes_the_status_the_dashboard_would_have` (an empty prompt must raise `no prompt`), so the retry is marked explicitly with `from_brief` instead.
- Firefox `--screenshot` cannot write to /tmp (snap confinement) and cannot send a cookie. What worked: profile and screenshots under `~/`, plus a tiny Node proxy that adds the session cookie.
- The local `app.py` dashboard was the first suspect. The live dashboard is the Cloudflare Worker (`deploy/worker/src/pages/`); `app.py` was not changed.

## Next Step
1. Check the rerun:
   `python3 -c "import json;d=json.load(open('/home/shahar/Projects/tachyon/clients/rosa/plans/2026-W50.json'));print(d['state'],d['current'],d['done'],d['failed'])"`
   and `ls ~/Projects/tachyon/clients/rosa/posts/2026-w50-*/video.mp4`.
   If the script died or hit the limit again, re-run it the same way (from `~/Projects/tachyon`, with `PYTHONPATH=$PWD .venv/bin/python <script>`). It only retries the slots still listed in `failed`.
2. Ask the user whether to merge PR #93. If yes: merge, delete the branch, deploy the Worker (`cd deploy/worker && npx wrangler deploy`; credentials in `.env.local`, see tachyon memory "Worker deploy credentials"), and remove the worktree.
3. Optional, not asked for: give "Failed" a distinct tag colour (the review nit).
