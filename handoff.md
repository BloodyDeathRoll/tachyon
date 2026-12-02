# Session Handoff — 2026-12-02

## Goal
Move Tachyon off the blocked `info@rosa.surf` Facebook account and the hotmail stopgap onto a new
Facebook account and a new Meta app, then onboard a second client user (Tal, client `talou`) who
connects his own Instagram.

## Current State
- New Facebook account `jp.einh@gmail.com` (user ID `61597057174091`) exists. It is ADMIN of the
  Rosa Surf business portfolio (`1818056105901368`) with full control of the RosaSurf Page
  (`1450505061475499`) and @rosa_surf_forecast. Verified through the API this session.
- New Meta app **Tachyon** `1203694948895086` (unpublished, owned by the new account, linked to the
  Rosa Surf portfolio). Use case: Instagram API with Facebook Login. Redirect URI
  `https://tachyon.os2.workers.dev/connect/callback`.
- `~/Projects/tachyon/.env.local` uses the new app (`META_APP_ID=1203694948895086`). Old file backed up
  as `.env.local.old-app-1497581085764373`. `check rosa` passed with `@rosa_surf_forecast`.
- PR #90 merged (`07bcf2e`): repo + Worker config switched to the new app. Worker deployed with the
  new `META_APP_SECRET`. Rosa reconnected through `/connect/rosa` at 13:26 Israel time.
- PR #91 merged (`c85b264`) and deployed: Connect now also asks for `business_management`.
- Tal: Google sign-in `tal@talouloren.com` is on the allowlist and a member of `talou` only.
  His personal Facebook (`facebook.com/talulashow`, "Talou Tal Oren") was added as Tester and is
  confirmed in the app's roles. His first connect ended on "This Facebook account manages no Page".
  **Not known yet:** whether his reconnect after #91 shows his TALOU L'OREN Page.
  Not verified that his Page sits in a business portfolio (the #91 hypothesis).
- User reported at end of session: the `info@rosa.surf` Facebook account was deleted (user's word,
  not checked by me; Meta keeps a grace period before final deletion).
- The hotmail account / old app `1497581085764373` is retired from Tachyon but not deleted. The user
  has not decided its fate.
- 3 Python tests fail on `main` too, independent of this work (see the 2026-11-13 handoff list:
  `test_calendar_places_video_in_its_slot`, `test_rewritten_voiceover_is_recorded_again`,
  `test_local_journal_outcome_is_write_once`). One test file needs playwright, not installed here.

## Active Files
- `deploy/worker/wrangler.toml` — `META_APP_ID` now `1203694948895086` (#90).
- `spine/review/app.py` — old-app check removed (#90).
- Worker connect scope list — `business_management` added (#91; see `git show c85b264`).
- `~/Projects/tachyon/.env.local` — new app ID/secret, new Rosa token (not in git).
- `~/.claude/projects/-home-shahar-Projects-tachyon/memory/meta-dev-block.md` — updated to the new app.

## Changes Made This Session
1. New FB account signup kept failing silently. Captured the submit in the Paradev browser pane:
   `caa_registration_homepage_submit` returned `"status":"HAS_ERRORS"`, `"created_user_id":null`,
   `"creation_errors":[]`. After removing the saved Rusty/hotmail profile from the pane, a fresh signup
   succeeded.
2. Invited `jp.einh@gmail.com` to the Rosa Surf portfolio with Full access + Page + Instagram from
   `info@rosa.surf`; accepted the invite in the pane as the new account.
3. New account registered as Meta developer (phone + email confirmed). Created app Tachyon, added the
   Instagram permissions, saved the redirect URI.
4. User saved the secret and a Graph API Explorer token in `.env.local`; local Rosa token switched.
5. PR #90: config to the new app. GitHub review, merge, Worker secret + deploy, Rosa reconnected.
6. Tal onboarding: allowlist + `talou` membership via `/admin/members`; Tester role on the app.
7. PR #91: `business_management` in the connect scope. Source for the hypothesis: Meta developer
   community thread https://developers.secure.facebook.com/community/threads/985555656616468
8. Walked the user through deleting the `info@rosa.surf` Facebook profile only (not Instagram).

## Failed Attempts
- Signup with `jp.einh@gmail.com` first "logged into" Rusty James (hotmail). Cause was the saved
  Rusty profile in the browser session, not the email: "Forgot password" found no account for it and
  Rusty's contact info did not list it. Clearing browser data in the user's own Firefox/Chrome did not
  help; removing the saved profile in the Paradev pane did.
- I wrongly told the user the gmail was attached to Rusty's account, and that "Shahar Naor" was a
  profile in Rusty's login. It is a Facebook Page. Do not repeat that diagnosis.
- Signup also failed once because the email field had a typo (`jp.ewinh@gmail.com`).
- "Please try closing and re-opening your browser window" error: no public reason exists; do not
  suggest phone app, VPN or other workarounds — the user rejected them strongly.
- Adding Tal by name "Talou L'oren" in app roles: no result. He needed a developer account first, and
  `facebook.com/talouloren` is his business Page, not a person.
- Tachyon sends no invite emails: inviting only allowlists the Google email. Send the link manually.

## Next Step
1. Ask the user what Tal saw on https://tachyon.os2.workers.dev/connect/talou after #91. If the Page
   still does not show, check his token's granted scopes and `me/accounts` vs
   `me/businesses` → `owned_pages` before changing more code.
2. Ask the user whether to delete the hotmail Facebook account and old app `1497581085764373`.
3. App `1203694948895086` is unpublished: every new client user needs a Tester role. Ask the user
   whether to start App Review / go Live for the Instagram permissions.
4. No approval from this session carries over. Ask before any remote action.
