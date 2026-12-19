# Tachyon Worker

The online half of [docs/CLOUDFLARE-PLAN.md](../../docs/CLOUDFLARE-PLAN.md): a
TypeScript Cloudflare Worker with D1 (`DB`) and R2 (`MEDIA`). So far: Google sign-in
(invite-only), members per client, the job queue the PCs poll, video upload to R2, and
`spine/db.py`'s methods as ops on D1 (`src/db.ts`, phase 1). The routes are listed at
the top of `src/index.ts`.

A PC uses it once `~/.tachyon/worker.json` names it (`spine/remote.py`); until then the
local system runs as it is. `python -m spine.migrate_d1 <client>` writes the SQL that
moves a client's `tachyon.db` and files online (its docstring has the two commands).

## A PC as a host (phase 2)

A new PC: `deploy/setup-pc.sh <worker url>` does the steps below after installing the
venvs, Remotion and the service (its header says what it needs first). Run it again after a node upgrade: the service's PATH names node's folder. A client's
`assets/` folder comes from its creator as a zip, by hand; the rest is pulled.

1. `python -m spine.worker login https://tachyon.<account>.workers.dev`: opens nothing
   itself; sign in at `<that url>/login` in a browser, paste the token it shows.
2. `python -m spine.worker run`, or install `deploy/tachyon-worker.service` (its header
   has the commands). The host registers with the clients whose `clients/<c>/assets/` it
   holds and polls for jobs every minute.
3. With a Worker configured, the dashboard's Generate week, Generate New, Revise, other
   formats and caption buttons write `jobs` rows (`spine/jobs.py`) instead of forking; the
   host runs them. A job runs only its kind's command for its own client and slot
   (`spine/worker.py` `ARGV`). The crontab's `spine.week auto` and publish lines stay
   until phase 4's cron takes them over.

## The Muse agent's daily brief

A client's Muse agent (Meta's agent, connected to its Instagram; Rosa's is "DD") sends one brief
a day with three ranked opportunities, to its own spec (`src/muse.ts`, schema
`ros-surf.tachyon-brief/v1`): `POST /v1/briefs` (202, a job per opportunity; the `brief_id` is the
idempotency key), `GET /v1/briefs/<id>` (where each video stands), `GET /v1/briefs/<id>/performance`
(the newest numbers of the live ones), `GET /v1/health`. An opportunity is the prompt of a
`produce` job, as Calendar > Add new makes one, on the next free Muse slot at least two hours ahead
(`MUSE_SLOTS`, 12:30, 16:30 and 18:30 on the account's clock (grants `timezone`, else Israel time), or the client's grants `muse_slots`; only the day the brief came, never the next); the video waits for approval like any
other. An expired opportunity, one classified `ignore`, or one that would expire before its slot is
left out (`skipped`). Not read, the operator's call: `approval_mode` (always review),
`target_platforms` (Instagram only), `template_id`. The agent is no user: it sends the client's
key, made on the Settings page (**Muse > New key**) and shown there once with the base URL.
Before the deploy that brings this in: `npm run db:remote` (the `muse_keys`, `muse_briefs` and
`muse_jobs` tables).

## The Member Action Center: blockers

A blocker (`src/blockers.ts`; the `blockers`, `blocker_videos` and `blocker_events` tables) is
something videos wait for: a member's input (spoken lines, a closing card) or a fix of ours. One
live blocker per root cause, its fingerprint `client:type:scope_key`: the same cause found on
another video adds that video to the task. There is no deadline: a blocker waits until what is
missing arrives, and its videos wait with it. A video that is cancelled leaves its blockers, and one
below the account with no video left closes (`expired`). Every status change is a row of the audit
trail: who, what, when, old, new. A blocker is its client's: another client's id is a 404.
A PC's plan validation reaches it through the DB ops `blocker_raise`, `blockers`, `blocker`,
`blocker_events` and `blocker_detach`.
The member sees their open tasks at the top of the Overview ("Needs you", `src/pages/needs.ts`),
one card per task with the videos it holds, and each task at `/<client>/needs/<id>`; a task
assigned to the system or the operator is not on that list.
Before the deploy that brings this in: `npm run db:remote` (the three tables).

## A member's Windows PC, with one file

What a member does, and nothing else (no terminal, no GitHub account, nothing typed or pasted):

1. On their Account page: **Connect this PC**. The browser downloads `Tachyon-Setup.cmd`
   (`GET /pc/setup.cmd`, `src/pc.ts`): three lines, with the Worker's address and a one-time
   code that this signed-in user has approved already (an hour, one use).
2. They open the file. Windows asks once whether to run a file from the internet (it is not
   signed; see "What Windows shows" below). A small window then shows each step.
3. A browser window opens for the Claude sign-in: their own Claude account.

Everything else is `deploy/install-pc.ps1`, from the bundle the file fetched:

- **Tools**, unpacked under `%LOCALAPPDATA%\Tachyon\tools` with no installer and no
  administrator: Python 3.12 (python.org's NuGet package), Node.js 22 (nodejs.org's zip), FFmpeg
  (gyan.dev's build, BtbN's as the second source), Git Bash (PortableGit: Claude Code's Bash
  tool), and Claude Code from its own installer. Nothing is added to the user's PATH; the PC's own
  Python or Node, if any, is left alone and not used.
- **The code**: a zip of `spine/`, `tools/`, `engines/`, `skills/`, `data/` and the four scripts,
  served to a signed-in PC (`GET /api/pc/bundle`), unpacked to `%LOCALAPPDATA%\Tachyon\app`.
  `deploy/setup-pc.ps1` then makes the venvs and installs Remotion, as on a checkout.
- **The sign-in**: the file's code is redeemed for the PC's own token (`POST /pc/link/redeem`,
  the `k: "h"` token of "A PC as a host"). A file works once, within an hour of its download:
  opened later, it opens `/pc/link`, where the signed-in user downloads a new one. No page
  approves a code a link brings, so a link sent to a member cannot connect another PC. The
  file itself is the sign-in for that hour: whoever opens it connects their PC to the account
  of the member who downloaded it, so it is not passed on.
- **What it downloads**: Python, Node.js, FFmpeg, Git and Claude Code come from their makers'
  own addresses over TLS, with no pinned checksum (as `deploy/setup-pc.sh` and the makers' own
  installers do). The bundle is checked against the sha256 its admin's upload named.
- **The keys**: `GEMINI_API_KEY` and `PIXABAY_KEY` are the operator's, held as Worker secrets
  and handed to the PC of a member or an admin (`GET /api/pc/state`), into `app\.env.local`.
- **The clients**: every client the user is a member of gets its folder (`clients\<c>\assets`,
  the brand text and grants pulled), so the PC registers as holding it and its jobs come there.
- **The job loop**: `deploy/run-pc.ps1`, hidden, started now and at every logon (a logon task
  named "Tachyon worker"; the user's Run key where Windows refuses the task). Jobs run as that
  Windows user, under their Claude login.
- **Updates**: the PC asks the Worker every hour; a newer bundle is installed between two jobs
  (`spine/pc.py`), and the setup runs again by itself when what it installs changed. Nobody
  reinstalls.

The Account page lists the user's PCs: Setting up, Ready (and whose videos it makes), Not answering.

### Deploying it

Once, before the deploy that brings this in:

1. `npm run db:remote` (the `pc_links` table).
2. `npx wrangler secret put GEMINI_API_KEY` and `npx wrangler secret put PIXABAY_KEY`: the keys
   the members' PCs are handed. Never in `wrangler.toml`, never printed.

After every merge that changes what a PC runs (`spine/`, `tools/`, `engines/`, `skills/`,
`data/`, the four `deploy/*.ps1`), on main, as an admin:

    python3 deploy/bundle-pc.py

It zips the commit (tracked files only: no media, no client folder, no secret) and puts it on
the Worker (`PUT /api/admin/pc/bundle`, R2 key `.pc/bundle.zip`). Until the first one is there,
Connect this PC says there is no software to hand out.

### What Windows shows

The file is an unsigned `.cmd` from the internet, so Windows asks before it runs. Which
question depends on the PC:

- **Windows 10 and 11, default settings**: "Open File - Security Warning ... The publisher could
  not be verified. Are you sure you want to run this software?" with **Run** and Cancel: one
  click. (Windows' reputation service does not rate `.cmd` files, so it is this older prompt and
  not the blue "Windows protected your PC" one an unsigned `.exe` gets, which hides its Run
  button behind "More info".)
- **Windows 11 with Smart App Control on** (new PCs, until Windows turns it off by itself or
  the user does): a downloaded `.cmd` is blocked, with no Run button. The way through is the
  file's Properties, Unblock, then open it. A signed installer is the only thing that avoids this.
- **The browser** may ask whether to keep the file, since it is a script.

No free certificate removes these: a code-signing certificate that Windows trusts costs money
every year (or the Microsoft Store, which signs for free, takes a packaged app and a review).

`.github/workflows/installer.yml` runs all of the above except the Claude sign-in on
`windows-latest`, against this Worker on a local port.

## A Windows PC, from a checkout

For someone with access to the repository (a member needs none of this: the section above).
A Windows PC runs a client's industry study and makes its videos, on its user's own
`claude` login (no Linux, no WSL, no GPU: the voice-over runs on Gemini). In PowerShell:

1. Get the code (a GitHub account with access to the repo):
   `git clone https://github.com/BloodyDeathRoll/tachyon.git $HOME\Projects\tachyon`
   (no Git yet: `winget install Git.Git` first, then a new PowerShell).
2. `cd $HOME\Projects\tachyon` and
   `powershell -ExecutionPolicy Bypass -File deploy\setup-pc.ps1 https://tachyon.<account>.workers.dev`.
   It installs what is missing with winget (Python 3.12, Git, FFmpeg, Node.js LTS) and Claude
   Code with its native installer, makes `.venv`, the faster-whisper venv and the rasterio venv,
   installs Remotion, sets `PYTHONUTF8=1`, asks once for `GEMINI_API_KEY` and `PIXABAY_KEY`
   (kept in `.env.local`), and signs the PC in: open `<worker url>/login?pc=1`, sign in with
   the Google account the admin invited, paste the token.
3. Run `claude` once in a new window and sign in with the member's own Claude account.
4. The script registers the task "Tachyon worker" (Task Scheduler): at every logon it starts
   `.venv\Scripts\python.exe -X utf8 -m spine.worker run` in a minimized window. Logs:
   `%USERPROFILE%\.tachyon\logs\worker.log`. Stop it: `Stop-ScheduledTask "Tachyon worker"`
   and close the window.
5. The member clicks Start learning on `/<client>/setup`: their PC runs the study
   (`spine/learn.py`), and from then on holds the client and makes its videos.

What differs on Windows lives in `spine/plat.py` (venv paths, npx's .cmd shim, the claude
prompt on stdin when the command line cannot carry it, file locks, the process check);
`.github/workflows/windows.yml` runs the setup script, the tests and a render smoke on
`windows-latest`.

## A new client (setup, learning, approval)

A client made on `/admin/clients` starts at `setup` and has one page, `/<client>/setup`
(`src/pages/setup.ts`), until its industry file is approved:

1. **Business**: the industry, a summary, links and files the Facebook Page does not cover.
2. **Learning**: a `learn` job. Any PC of the user that runs `claude` claims it (no PC holds
   the client's folder yet), studies the industry (`spine/learn.py`, the "Industry study" of
   `skills/intake/SKILL.md`) and reports each finished stage with its heartbeat.
3. **Approve**: `industry.md` and `industry-short.md` (client files) as a short and a long view.
4. **Active**: the cron's `week auto` and every other page start only now.

An existing D1 needs `migrations-0004-client-status.sql` once, then `npm run db:remote`, both
before the deploy.

A D1 created before `users.host_epoch` (a PC's own token, which the dashboard's Sign out does not
end) needs `migrations-0005-host-epoch.sql` once, before the deploy.

A D1 created before `post_formats` (a reel's other formats, for the video page's tabs and downloads)
needs `npm run db:remote` once, before the deploy.

A D1 created before `blocker_drafts.made_by` (spoken lines Tachyon drafts for a member, #140) needs
`migrations-0007-draft-made-by.sql` once, before the deploy.

A D1 created before `proposals` (what Tachyon read in a member's message, #138) needs
`migrations-0008-proposals.sql` once, then `migrations-0009-proposals-once.sql` if it took 0008
before the unique index, both before the deploy.

## Run without an account

```sh
npm install
npm test          # esbuild bundle, then node --test against Miniflare's local D1 and R2
npm run typecheck
```

`tests/test_remote_db.py` (repo root, pytest) starts `test/serve.mjs`, the same Worker
on a local port, and runs the Python `RemoteDB` against it; it skips without `node_modules`.

## Publishing from the Worker (phase 4 cutover, per client)

The cron (`src/cron.ts`, every minute) publishes for every `clients` row whose
`publisher` is `worker` and that has a token. Nothing publishes until both hold.

1. Set `MEDIA_PUBLIC_URL` in `wrangler.toml` to `https://<worker host>/ig` (the bucket stays
   private; the Worker serves waiting videos itself); secrets `TOKEN_SECRET`, `META_APP_SECRET`,
   `VERCEL_TOKEN` (`npx wrangler secret put ...`), `META_APP_ID` in `wrangler.toml`.
2. Connect the client: `<worker url>/connect/<client>` in a browser signed in at `/login`.
3. On the creator's PC the host loop runs (`spine.worker run`). Approving a video in the
   local dashboard enqueues an `upload` job: the host sends `video.mp4`, `cover.jpg` and
   the text files up. Every later change to the video's caption, comment or meta is sent
   again by the dashboard.
4. Right after a publish: remove the crontab's `spine.publisher.publish --queue`,
   `spine.measure.insights` and `spine.week auto` lines (the cron does all three for a
   `worker` client), then
   `npx wrangler d1 execute tachyon --remote --command "UPDATE clients SET publisher = 'worker' WHERE id = '<client>'"`.
   Rollback is the reverse order. The two never both publish.
5. First, a dry week with the kill tests in docs/CLOUDFLARE-PLAN.md phase 4.

## When the account exists

Only on the Tachyon account (not Rosa's, not OneShot's). Use a scoped API token
(`CLOUDFLARE_API_TOKEN`), never `wrangler login` on the host.

1. `npx wrangler d1 create tachyon` → put the id in `wrangler.toml`.
2. `npx wrangler r2 bucket create tachyon-media`.
3. `npm run db:remote` (the schema is idempotent). A D1 created before PR #63 also needs
   `npx wrangler d1 execute tachyon --remote --file migrations-0002-story.sql` once.
4. `npx wrangler secret put SESSION_SECRET` (32+ random bytes),
   `npx wrangler secret put GOOGLE_CLIENT_SECRET`; set `GOOGLE_CLIENT_ID` in
   `wrangler.toml` from the Tachyon Google OAuth client.
5. Seed the first admin:
   `npx wrangler d1 execute tachyon --remote --command "INSERT INTO users (email, admin, created_at) VALUES ('you@example.com', 1, strftime('%s','now') * 1000)"`.
   Every later user, membership and client goes through `/api/admin/*` (`src/admin.ts`; the
   pages come with phase 6), with the admin's session token:
   `curl -H "Authorization: Bearer $T" -H "Content-Type: application/json" -d '{"email":"them@example.com"}' <url>/api/admin/users`.
6. `npm run deploy`.
7. A client's brand text lives online once migrated (`client_files`); a PC gets it back with
   `python -c "from spine import clients as C; print(C.pull('rosa'))"`, and the host loop
   does that before every job.
   No page edits that text online yet, and a job's `pull` overwrites a local edit of
   `brand.md` (and the other markdown). Send one edited file up with
   `python -c "from spine.db import DB; DB.for_client('clients/rosa').set_client_file('brand.md', open('clients/rosa/brand.md').read())"`.
   Never re-run `spine/migrate_d1.py` for that: it replaces every table's rows for the client.
