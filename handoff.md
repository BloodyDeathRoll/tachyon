# Session Handoff — 2026-12-04

## Goal
Get Rosa's W50 videos made and the pipeline unstuck: fix why w50-01 failed to re-render, render every W50 video left in SCRIPTED, keep Instagram connected (Meta blocked the app), and land the fixes.

## Current State
- Main is at `d98323c`. The Worker on main is deployed (version `be4e8004`, `META_APP_ID` 1497581085764373). No open PRs.
- Instagram: Rosa is reconnected on the hotmail app 1497581085764373 (journal `meta.connect` 2026-12-03 21:47 UTC). Profile, ig_audio and insights all returned 200.
- **Talou's stored token is dead** (`API access blocked`, from the blocked app 1203694948895086). It needs a reconnect at https://tachyon.os2.workers.dev/connect/talou.
- Rendering: `~/.tachyon/w50-produce.py` runs detached (setsid) from `~/Projects/tachyon` and logs to `~/.tachyon/logs/w50-produce.log`. It calls `spine.week.produce` for w50-04..14 and skips slots not in BRIEFED/SCRIPTED. On Claude's "hit your 5-hour limit · resets X" it sleeps until the reset + 2 min and retries the same slot.
  - Done, awaiting review: w50-04, 05, 06, 07, 08.
  - w50-09 restarted at 15:42 local. w50-10..14 are not made yet.
- w50-01: published 2026-12-03 12:29 UTC, now MEASURING.
- w50-02: QUEUED for 2026-12-07 18:30 UTC.
- w50-03: re-rendered with a satellite map (job 118). It is NEEDS_INPUT because the safe-zone check fails (reel 0.90x, story 0.91x). The "Northfield" song is mixed in (job 111).
- Safe-zone FAIL (text in bands > 0.6x) shows up on most W50 cuts. It was not looked into.
- Host PC code: the PC worker (`spine.worker run`, pid seen 13831) runs from `~/Projects/tachyon`, which is on branch **higgs-film** with uncommitted changes (`tools/vo_check.py`, captures.json). It does NOT have the #92/#93/#95 Python fixes. Merged main is not on the PC.
- Pre-existing test failures on main (not from this session): `test_calendar_places_video_in_its_slot`, `test_rewritten_voiceover_is_recorded_again`, `test_remote_db.py::test_local_journal_outcome_is_write_once`.

## Active Files
- `spine/revise.py` `run()`: a slot found in NEEDS_APPROVAL goes to REJECTED first (#92).
- `spine/worker.py` `run_job()`: a failed job still runs `push_changed`; any error is appended to the job's own error (#92). `before()`: from_brief rebuilds `brief.md` from meta.json (#93).
- `spine/week.py` `brief_md()`: the shared brief format (#93).
- `spine/tracks.py` `_ig_known`: the newest cached list wins (#95).
- `deploy/worker/src/pages/account.ts`: a live Graph check per account (Connected / Not working: reconnect / Couldn't check), a 4 s AbortSignal, and the post-Connect banner (#94).
- `deploy/worker/src/connect.ts` `pick()`: 303 to `/account?connected=<client>` (#94).
- `deploy/worker/src/graph.ts` `request()`: optional `signal` (#94).
- `deploy/worker/src/pages/shell.ts` `tagFor`: every failed run reads "Failed" (`tag need fail`, red dot) (#93, #96).
- `deploy/worker/src/pages/video.ts` `igKnown`: newest list first; skips non-object values (#95).
- `deploy/worker/wrangler.toml`: `META_APP_ID = "1497581085764373"` (#94).
- `~/Projects/tachyon/.env.local`: META_APP_ID/SECRET swapped to the hotmail app. Backup: `.env.local.old-app-1203694948895086`.
- `~/.tachyon/w50-produce.py`: the W50 render runner (outside the repo).
- `~/Projects/tachyon/handoff.week-failed-slots-2026-12-03.md`: another session's uncommitted handoff, saved before its worktree was removed.

## Changes Made This Session
1. w50-01 review. Run 1 failed because Gemini TTS read the script twice in all 5 takes (vo_check rejected them). Run 2 failed with `NEEDS_APPROVAL -> RENDERED is not allowed`, because the Worker's Re-run only enqueues. Also, the re-run's `pull()` wrote the old Nazaré meta.json/caption over the edit. Fixed in #92.
2. Re-ran w50-01 by hand: restored The Pass VO script and caption (facts from byronbay.com and beachsafe), set the state to REJECTED, and enqueued job 99. The VO was heard back clean.
3. Closed the stale `pc` job 80 (w49-06).
4. Meta app 1203694948895086 got "API access blocked" (subcode 5258005), and Facebook Login showed "Feature Unavailable". The SMS check never arrives. The user chose to swap back to the hotmail app (#94); the user reconnected Rosa.
5. Account page: the user asked for a connected indicator and a "Connected" banner inside the Account tab after Connect. Both are built live-checked, because a stored token alone lied (Rosa's and Talou's were dead).
6. The user asked to land all open PRs: #92, #93 (another session's: red Failed tag, brief rebuilt from meta), #94. Each review finding was fixed and re-reviewed, then merged, deployed, and the branches/worktrees cleaned up.
7. w50-03's song failed to mix 3 times: the pick used a Nov 26 list whose link expired on Nov 30 (403). Fixed in #95, then re-mixed (job 111).
8. w50-03's revise (job 112) timed out after 25 min (`EDIT_TIMEOUT`) after the edit was already written. I checked stills at 0.3–22.5 s and rendered only (job 118).
9. #96: every failed run reads "Failed" with a red dot (asked by the user).

## Failed Attempts
- Gemini TTS `g38lite:Gacrux` read the script twice in 5/5 takes on 2026-12-02. A single take on 12-03 was clean. The cause is unknown.
- A Claude subscription error at 09:12 on 12-04 ("can't use your Claude subscription … payment past due") failed w50-08..14 instantly. The runner only waits on the 5-hour-limit text. It was restarted by hand once the CLI answered again.
- Syncing `brief.md` through D1 POST_FILES (for #93) was dropped: after Generate New, a stale brief would come back via pull and skip re-planning.
- The `outboundService` option inside Miniflare `config` is invalid. It goes in `dev: { outboundService: { type: "fetcher", handler } }`, as a sibling of `config`.
- `pkill -f` with a pattern also matched my own shell command and killed it. Use `pgrep -f "^node …"` and kill by pid.

## Next Step
1. Watch `~/.tachyon/logs/w50-produce.log` until "ALL FINISHED". Then, for each new slot with a voice-over, run `~/.cache/tachyon-tts/venv/bin/python tools/vo_check.py clients/rosa/posts/<slot>/vo.wav "<script>"` (on vo.wav — the final mp4 has music, which vo_check reads as noise).
2. If the runner stops on a non-limit Claude error, re-run: `cd ~/Projects/tachyon && PYTHONPATH=$PWD setsid nohup .venv/bin/python ~/.tachyon/w50-produce.py >> ~/.tachyon/logs/w50-produce.log 2>&1 < /dev/null &`
3. Ask the user whether to bring merged main onto the PC checkout (`~/Projects/tachyon` is on higgs-film with uncommitted work). Until then the host lacks #92/#93/#95, and failed revises need the manual path: set state REJECTED + revise.json step, then `J.enqueue("revise", …, {"argv": […], "notes": …})`.
4. Ask the user to reconnect Talou.
5. Flagged but not acted on: w50-02 (Jaws) and w50-05 (Waimea) are big-wave spots, the kind the user's w50-01 note rejected for this audience.
