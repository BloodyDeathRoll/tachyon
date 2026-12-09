# Session Handoff — 2026-12-09

Times are Asia/Jerusalem unless marked UTC.

## Goal
Clean up the branches that were already merged, get the work that lived only on side branches into `main` (the long-lived `higgs-film` branch), and leave an up-to-date handoff on `main`.

## Current State
- Before this file's own PR (#100, `handoff.md` only), `main` is at `618e6dd` (#99, this handoff's first version) on top of `0ebb9ee` (#98, squash of `higgs-film`). Everything that was on `higgs-film` is in it. The subject of `618e6dd` says "Handoff 2026-12-04"; its content is the 2026-12-09 handoff.
- `~/Projects/tachyon` (the PC checkout that runs the worker, dashboard and videos) is on branch `main`. Untracked there: `clients/rosa/posts/2026-w50-11/film/.work/`, `env.tar.xz`.
- The PC worker runs the code of `main` `618e6dd`: restarted 2026-12-09 14:10 (`spine.worker run`, pid 2145986, log line `host SMF registered: clients ['rosa']`). It is the systemd user unit `tachyon-worker` (`~/.config/systemd/user/tachyon-worker.service`). From a shell with no session bus, `systemctl --user` needs `XDG_RUNTIME_DIR=/run/user/$(id -u)`.
- Open PRs: none besides the one that carries this file.
- Branches: only `main` on GitHub once this PR's own branch (`handoff-2026-12-09`) is merged and deleted. Locally `main` and the session's worktree branch `cleanup-all-branches-were-6d7cf47b`.
- Tests on `main` `0ebb9ee`: Python 326 passed, 3 failed, 9 skipped. Worker (`deploy/worker`, `npm test`) 110 passed; `tsc --noEmit` clean there and in `engines/remotion`.
  - The 3 failures were on `main` before #98 too (`50a0f99`): `tests/test_dashboard.py::test_calendar_places_video_in_its_slot`, `tests/test_dashboard.py::test_rewritten_voiceover_is_recorded_again`, `tests/test_remote_db.py::test_local_journal_outcome_is_write_once` (it gets a `RemoteDB` where it expects the local one). Not looked into.
- Rosa posts, read from the live DB (D1 through the Worker) 2026-12-09 13:55:
  - QUEUED: w50-13 → 2026-12-09 20:30, w50-14 → 2026-12-10 08:30, w50-12 → 2026-12-11 08:30, w50-10 → 2026-12-12 08:30.
  - MEASURING: w50-01..09, w50-11, w49-06.
  - FAILED: w49-15 (`Error: Graph -1/2207085: Fatal`, slot 2026-12-01 20:30). Not looked into.
  - ANALYZED: the rest of W49. No W51 post exists.
- The W50 render runner (`~/.tachyon/w50-produce.py`) logged `ALL FINISHED` on 2026-12-05 03:16. Its log has w50-13 as `FAILED no index.html written`; the DB now has w50-13 QUEUED, so it was made after that.
- Not re-checked since the 2026-12-04 handoff (treat as unverified): Talou's Instagram token was dead and needs a reconnect at https://tachyon.os2.workers.dev/connect/talou; the Worker was deployed from `d98323c`. Whether the Worker was deployed after #97 (which changed `deploy/worker/src/pages/shell.ts` and `video.ts`) was not checked. #98 changes nothing under `deploy/worker`.

## Active Files
Changed this session, all in #98 on top of the `higgs-film` work:
- `spine/tracks.py` `ig_song()`: when the cached link fails to download, it searches by title for a fresh one before refusing.
- `spine/voice.py` `vo_file()`: passes names to the check as `Rosa/Roza` for Dia and Kokoro, plain `Rosa` for Gemini; a check that could not run raises `vo_check could not run` instead of counting as a cut take.
- `tools/vo_check.py` `check()`: a name heard as the spelling the engine was given (`Roza`) is the name; "Raza" is still refused.
- `tools/footage.py` `used_ids()`: an id is read only from Pixabay's own file names (`<id>[-<n>]_<size>.mp4`), not from `2026-w50-10-reef.mp4`.
- `spine/revise.py` `SAT_PY`, and `spine/week.py` `ALLOWED_FILM`: the satellite venv path comes from `Path.home()`.
- `tests/test_higgs.py`: the joke-line limit it expects is 18, as `spine/higgs.py` `JOKE_MAX` has been since 2026-11-12.

What #98 brought to `main` from `higgs-film` (28 commits, 2026-11-10 to 2026-12-06): `clients/rosa/posts` W47–W50, `clients/rosa/higgs-hook/<slug>/`, `engines/remotion/src/higgs/HiggsFilm.tsx` (replaces `HiggsHook.tsx`), `engines/remotion/src/films/film-2026-w50-10.tsx`, `tools/footage.py`, `tools/vo_check.py`, and changes in `spine/higgs.py`, `voice.py`, `tracks.py`, `revise.py`, `week.py`, `worker.py`, `manual.py`, `review/app.py`.

## Changes Made This Session
1. Branch audit. `git branch --merged` showed nothing, because this repo squash-merges. Checked each branch by PR state and by content instead.
2. Deleted merged branches (local only, none had a remote): `combo-check` (three merge commits, no content of its own) and `worker-crons-fix` (its tip is an ancestor of the head of PR #53, merged 2026-11-11).
3. `higgs-film` and `handoff-2026-12-04` had real content and no PR. Pushed both and opened #98 and #99.
4. #98 review, 5 findings. Fixed 4 (files above). Kept one: `--permission-mode bypassPermissions` in `spine/revise.py` `_edit()` stays, as the operator decided on 2026-11-10 that the revise agent never stops an edit note on a permission.
5. Two tests failed on `higgs-film` that pass on `main`:
   - `test_ig_song_searches_again_when_the_cached_link_expired`: commit 8d1a2d7 had dropped the retry from `ig_song()` and left its test. Restored the retry.
   - `test_check_catches_bad_scripts`: the test still said 16. The user chose on 2026-12-09: 18 is right, update the test.
6. Re-reviewed twice (clean), squash-merged #98 as `0ebb9ee`, deleted `higgs-film` on GitHub.
7. Moved `~/Projects/tachyon` from `higgs-film` to `main` (local `main` fast-forwarded first, so the switch changed 29 code files and no client file), then deleted the local `higgs-film`.
8. Replaced the 2026-12-04 handoff in #99 with this one and merged it as `618e6dd`.
9. The user judged the rest not relevant and said to delete them (2026-12-09): `login-board` (PR #79, a sign-in design closed unmerged 2026-11-15; `main` uses the ring of #81) and `handoff-2026-10-29-night`, `-11-12`, `-11-15`, `-11-30`, `-12-02` (old `handoff.md` snapshots). Deleted on GitHub and locally. `handoff.w45-2026-11-01.md` existed only on `handoff-2026-11-12` and went with it.
10. Restarted the PC worker on the user's request: `systemctl --user restart tachyon-worker`, while idle (last job 157 finished 09:02).

## Failed Attempts
- `git branch --merged origin/main` and `git cherry` do not see squash merges. `combo-check` and `worker-crons-fix` both looked unmerged that way.
- `git merge-tree --write-tree origin/main <branch>` equal to main's tree works as an "already in main" test only while the PR got no later commits. After the review fixes it said `higgs-film` was not in `main`. What proves it: the local tip is an ancestor of the merged PR head, and the squash tree equals `merge-tree <old main> <PR head>`.
- `systemctl --user list-units` printed nothing from the agent's shell, and I wrote that the worker was not a systemd unit. The command had failed (`$XDG_RUNTIME_DIR` not defined). `/proc/<pid>/cgroup` showed `tachyon-worker.service`.
- `gh pr merge --squash` named the squash commit after the PR's first title, not the one set minutes earlier through the REST API.
- `gh pr edit --title` fails here with a GraphQL "Projects (classic)" error; `gh api -X PATCH repos/<o>/<r>/pulls/<n> -f title=…` works.
- `gh pr list --head <branch>` finds nothing for a branch that was renamed or squash-merged from another name (`worker-crons-fix` vs `worker-crons`). Compare against the merged PR's `headRefOid`.

## Next Step
1. Check on https://tachyon.os2.workers.dev/account whether Talou is connected, and whether the deployed Worker has #97.
2. Open items nobody looked into: the 3 failing tests on `main`, w49-15 FAILED.
