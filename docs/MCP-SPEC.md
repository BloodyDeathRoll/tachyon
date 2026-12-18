# Tachyon MCP endpoint: spec

Status: built (`deploy/worker/src/mcp.ts`, `src/oauth.ts`). Connector URL: `https://tachyon.os2.workers.dev/mcp`.

Goal: Claude in the Claude app can do everything the Tachyon web app lets a member do, through a
remote MCP server on the same Worker.

Decision (2026-12-18): Claude may do anything the signed-in user can do on the web app, with no
exceptions: publishing, the emergency stop, secrets the page shows the user, and the admin tools
for a user who is an admin. Every tool runs as that user, with the same checks as the page.

Source of truth for this inventory: the live Worker code at `69c35d6`
(`deploy/worker/src/`: `index.ts`, `state.ts`, `pages/*.ts`). Each tool below names the handler
it reuses.

---

## 1. Transport

- Remote MCP server, Streamable HTTP, at `POST|GET /mcp` on the `tachyon` Worker
  (`https://tachyon.os2.workers.dev/mcp`).
- Both protocol eras on one endpoint: 2026-07-28 (current: no handshake, `server/discover`, the
  version on every request in `MCP-Protocol-Version` and `params._meta`, `Mcp-Method`/`Mcp-Name`
  checked against the body) and 2025-11-25, 2025-06-18, 2025-03-26 (`initialize`). Claude's
  connector docs say some Claude connections still use `initialize`.
- Stateless handler: no MCP SDK, one JSON response per POST. Cloudflare's remote-MCP guide says it needs
  no Durable Object or session. State stays in D1 and R2 as today. This keeps it on the Workers
  Free plan.
- Users add it in claude.ai as a custom connector.
- `/mcp` is matched in `route()` before the page routes. `/mcp` is not a client id: `ID` in
  `pages/index.ts` would accept it, so the router must take it first.

## 2. Auth

- OAuth 2.1 through `@cloudflare/workers-oauth-provider` (npm 1.5.0). The Worker becomes the
  authorization server and the MCP resource server.
- The `/authorize` step uses the existing Google sign-in: the same invite-only `users` row and
  the same `session_epoch` check. The library's README says the provider "is not an identity
  provider": the app signs the user in, asks for consent, then calls `completeAuthorization()`.
- The grant carries `users.id`. Every tool call resolves it to a `UserRow` and runs the same
  `member(env, user, client)` check as the pages. Admin tools also check `user.admin`.
- Client registration: Client ID Metadata Documents (preferred by the library) plus Dynamic
  Client Registration. Which of the two claude.ai uses is open question Q1.
- Revocation: Sign out (`session_epoch + 1`) also kills MCP tokens. The token stores the epoch,
  as `session.ts` does today.
- No authless endpoint. `/mcp` without a valid token returns 401 with `WWW-Authenticate`.
- Storage: the library needs a KV namespace bound as `OAUTH_KV`. The KV Free plan allows 1,000
  writes a day, which is enough for token issue and refresh at this scale. See Q2.

## 3. Statuses

Tachyon has four kinds of status. `list_statuses` returns all four.

### 3.1 Video state (`posts.state`, `state.ts`)

| State | Meaning | Shown in the app as | Next states |
|---|---|---|---|
| IDEA | Slot booked, nothing written | Not on the plan | BRIEFED, REJECTED |
| BRIEFED | Brief written | In production | SCRIPTED, REJECTED |
| SCRIPTED | Film written, waiting to render | In production | RENDERED, REJECTED |
| RENDERED | Rendered, waiting for QA | In production | QA |
| QA | Automatic QA running | In production | NEEDS_APPROVAL, SCRIPTED (revision), NEEDS_INPUT (2 rounds failed) |
| NEEDS_APPROVAL | Ready, waiting for a human | Needs approval | APPROVED, REJECTED, MANUAL_HANDOFF |
| NEEDS_INPUT | QA failed twice; a human decides | QA failed | SCRIPTED, REJECTED, APPROVED |
| APPROVED | Approved, has a slot | Scheduled | QUEUED, PAUSED, REJECTED, MANUAL_HANDOFF, NEEDS_APPROVAL (revoke) |
| QUEUED | Waiting for its time; the cron publishes it | Scheduled | PUBLISHING, PAUSED, REJECTED, MANUAL_HANDOFF, NEEDS_APPROVAL |
| PAUSED | Held off Instagram | Paused | QUEUED, REJECTED, MANUAL_HANDOFF, NEEDS_APPROVAL |
| PUBLISHING | Graph API publish in progress | Scheduled ("Publishing…") | PUBLISHED, FAILED, MANUAL_HANDOFF |
| PUBLISHED | Live on Instagram | Live | MEASURING, REMOVED |
| MEASURING | Live, insights being collected | Live | ANALYZED, REMOVED |
| ANALYZED | Live, insights final | Live | REMOVED |
| REJECTED | Sent back with a note (re-render), or replaced | Re-rendering while the job runs | SCRIPTED, NEEDS_APPROVAL |
| FAILED | Publishing failed once | Publish failed | QUEUED, MANUAL_HANDOFF |
| MANUAL_HANDOFF | Publishing failed twice: post by hand, then link | Post by hand | PUBLISHED, REJECTED |
| REMOVED | Deleted from Instagram | Removed | none |

Two label overrides come from `tagFor()` (`pages/shell.ts`):
- A running `produce` job shows **In production**. A running `revise` or `pc` job shows **Re-rendering**.
- A failed job on a REJECTED, BRIEFED, SCRIPTED or NEEDS_APPROVAL video shows **Failed**, with
  Re-run.
- A NEEDS_APPROVAL or NEEDS_INPUT video with no file in R2 and none on a PC shows **Waiting for
  the file**, with no Approve.

Derived flags, all from existing code:
- `publishing`: PUBLISHING, or QUEUED and due.
- `caption_locked`: PUBLISHING, PUBLISHED, MEASURING, ANALYZED, MANUAL_HANDOFF, or `published_at` set.
- `deletable`: not caption-locked and no job running.
- `movable`: IDEA through PAUSED, plus REJECTED.
- `live`: PUBLISHED, MEASURING, ANALYZED.

### 3.2 Job state (`jobs.state`)

`queued | running | done | failed`.

Kinds: `plan` (the week), `produce`, `revise`, `formats`, `track`, `caption`, `upload`, `spec`,
`learn`, `pc`, `voice`, `auto`.

A failed job whose result holds "Claude limit reached:" pauses the client until its reset
(`jobs.ts pausedUntil`). While paused, every Re-run, Try again and Continue is hidden.

### 3.3 Week state (the Overview's "Next week" card, `weekCard()`)

| State | Card shows | CTA |
|---|---|---|
| none | "N videos" | Prepare next week |
| queued / running | "Planning the week…" / "Waiting for a PC…" | none |
| done (videos planned) | "X of N ready", "k failed" | Open the week; Re-run the k failed (when any failed, not paused) |
| limit, before the reset | "Paused: Claude's session limit…", the resume time | none (it goes on by itself) |
| limit, after the reset | "limit has reset" | Continue now |
| failed | "The week stopped: <reason>" | Try again (not while paused) |

Always shown: the "Prepare automatically every <day>" switch.

### 3.4 Client state (`clients.status`, `pages/setup.ts`)

`setup → learning → review → active`. A client that is not active has only its Setup page.

| Status | CTAs |
|---|---|
| setup | save, add source, remove source, start study, import research file |
| learning | stop, retry (not while paused) |
| review | save, draft answers, approve, study again, ask for changes |
| active | save, draft answers, export |

---

## 4. Read tools

All are read-only (`readOnlyHint: true`). All take a `project` (client id) and check membership.

### `list_projects`
- Input: none.
- Output: `[{id, name, status, ig_username, connected, pc_down}]`, the user's clients from
  `clientsOf()`.

### `list_statuses`
- Input: none.
- Output: the four tables in §3. For each video state: `meaning`, `label`, `next`, and the
  action tools allowed in it (from §5).

### `list_videos`
- Input: `{project, status?: state | label, week?: "YYYY-Www", cursor?, limit? (≤50)}`.
- Output: `{videos: [{id, title, state, label, stage, scheduled_at, published_at, updated_at,
  needs_action, available_actions, qa_verdict, job?: {kind, state, error?}}], cursor}`.
  - `stage`: the label from `tagFor()`.
  - `needs_action`: the label is "Needs approval" or "Failed".
  - `available_actions`: the tools from §5 whose guards pass right now. This is the same logic
    that decides which buttons the video page draws.

### `get_video`
- Input: `{project, id}`.
- Output:
  - Identifiers: `{id, title, state, label, scheduled_at, published_at, permalink, engine}`.
  - Text: `brief, hook, angle, caption, first_comment`.
  - `meta`: the useful keys of `meta.json` (title, pillar, angle, cta, track, story, theme,
    duration_s).
  - `qa`: the QA report text (`/v/<slot>/qa`).
  - `history`: journal rows for the slot (`ts, action, note, by`).
  - `jobs`: the newest job per kind.
  - Music: `music: {track, title, artist}`.
  - Toggles: `replies: {custom, comments, dm}`, `ai_label`.
  - `formats`: other ratios made.
  - `available_actions`.
  - `thumbnail_url` and `preview_url`: signed, about 1 h, no sign-in (§6). Also `story_preview_url`
    when a story cut exists.
  - When live: `performance: {views, likes, comments, shares, saves, …}`.
- Errors: 404 for no such video.

### `get_activity`
- Input: `{project, since: ISO, limit? (≤200)}`.
- Output: `{events: [{ts, kind, video?, summary, by, via}], next_since}`. It merges journal rows
  (state changes, publishes, removals, actions) and job state changes (`jobs.updated_at`).
  Polling with `next_since` makes a status check one cheap call.

### `get_overview`
- Input: `{project}`.
- Output: the Overview in data form:
  - `week`: §3.3 state, reason, resume_at, counts.
  - `to_approve`: count.
  - `pc`: whether a PC is answering (`pcDown`).
  - `paused`: Claude limit, with its time.
  - `account_stats`.
- Why: it answers "what's the state of my week" without listing every video.

### `get_calendar`
- Input: `{project, week?: "YYYY-Www" | month?: "YYYY-MM"}`.
- Output: the publishing slots (`grants.slots`, UTC and the user's zone), and each slot's video
  or `open`.

### `get_insights`
- Input: `{project, range?: "7d"|"28d"|"90d"|{from,to}}`.
- Output: what `/insights` shows: account stats, the per-post table, followers, and dropped
  followers.

### `list_music`
- Input: `{project, source: "library"|"instagram", query?}`.
- Output: tracks `{id, title, artist, duration, preview_url?, usable}`.
  - The library is `tracks.json` in R2.
  - Instagram uses `/api/ig/<client>/audio?q=`.
  - `usable` is false for an Instagram song with no preview file. The `track` action refuses those.

### `list_byhand_candidates`
- Input: `{project, id}`.
- Output: recent unlinked posts on the account (`candidates()`):
  `{media_id, timestamp, caption, permalink, best_match}`.

### `get_settings`
- Input: `{project}`.
- Output:
  - `slots` (UTC and local).
  - `auto_reply: {comments, dm}`.
  - `emergency_stop`.
  - `week_prep: {auto, day}`.
  - `instagram: {connected, username, token_expires}`.
  - `muse_key: {exists, used_at}` (never the key).

### `get_setup`
- Input: `{project}`.
- Output: the client status, the intake (business, sources), study progress (`STAGES`), the
  industry file (short and long), and the open questions with their drafted answers.

### `list_pcs`
- Input: none.
- Output: the user's PCs `{name, clients, last_seen, up}` (`/account/pcs`).

---

## 5. Action tools

Rules for every action tool:
- It calls the same function the form POST calls, with the same `Page` context, so validation,
  permissions, transitions and job queueing don't fork. The pages' handlers return 303
  redirects, so each needs a thin data-returning core that both the page and the tool call
  (§7, item 1).
- A refused action returns an MCP tool error: `{error, detail}`, the same code and sentence as
  the page's banner.
- On success it returns `{ok: true, video?: <get_video summary>, job_id?}`.
- Every action writes a journal row with `via: "claude"` (§6).

Annotations:
- `destructiveHint: true` on anything that publishes, deletes, replaces the cut or removes from
  Instagram. `false` on the rest.
- `idempotentHint` is noted per tool.
- `openWorldHint: true` only where Instagram is called.

### 5.1 Review a video (`POST /<c>/v/<slot>/decide`, `decide()`)

| Tool | Input | Allowed when | Side effects | Hints |
|---|---|---|---|---|
| `approve_video` | `{project, id, note?, caption?}` | NEEDS_APPROVAL or NEEDS_INPUT, with the file in R2 or on a PC (else 409 "file"). An upload also needs its `spec` check passed with no issues. | → APPROVED. Takes the calendar's slot, or the next free one (409 when none). Saves `caption` when given. Queues `upload` if R2 has no file. | idempotent: no. destructive: no. |
| `request_revision` | `{project, id, instructions}` (required) | NEEDS_APPROVAL, NEEDS_INPUT, MANUAL_HANDOFF. The film engine must be `html` or `remotion`; an upload or template returns 409 "use Generate New". | → REJECTED with the note. Queues `revise`. UI name: Edit → Update. | destructive: no (the old cut stays until the new one) |
| `regenerate_video` | `{project, id, prompt, engine?: html\|remotion\|templates\|random}` | NEEDS_APPROVAL, NEEDS_INPUT. No job running. | Queues `produce`. → REJECTED → SCRIPTED. The current cut is replaced. UI name: Generate new. | **destructive** |
| `retry_job` | `{project, id}` | The video's newest make job failed and was not a `pc` render. Not while Claude's limit is paused (no-op). | Queues the same job again. UI name: Re-run. | idempotent: yes while one is open |
| `retry_publish` | `{project, id}` | FAILED | → QUEUED on the next free publishing time (its own time while that is still ahead and free). Never out at once. UI name: Schedule it for <time>. | **destructive**, openWorld |
| `revoke_approval` | `{project, id, note?}` | APPROVED, QUEUED, PAUSED | → NEEDS_APPROVAL. Stays off Instagram until approved again. UI name: Edit. | idempotent |
| `publish_now` | `{project, id}` | APPROVED, QUEUED | Moves the slot to now. → QUEUED. The cron publishes within a minute. | **destructive**, openWorld |
| `pause_video` | `{project, id}` | APPROVED, QUEUED (not while publishing) | → PAUSED | idempotent |
| `resume_video` | `{project, id}` | PAUSED | → QUEUED. If its time has passed, it is moved to now and goes out. | **destructive** when overdue |
| `set_custom_time` | `{project, id, at: ISO with offset}` | movable, not publishing | Moves the slot. Refused for a past time or a taken one. | idempotent |
| `edit_caption` | `{project, id, caption}` (≤2200) | not caption-locked | Writes `caption.txt` | idempotent |
| `edit_first_comment` | `{project, id, text}` (≤2200) | not caption-locked | Writes `first_comment.txt` | idempotent |
| `generate_caption` | `{project, id}` | not caption-locked, no caption yet, a video exists | Queues `caption` | idempotent |

### 5.2 Video options (`POST /<c>/v/<slot>/<action>`, `act()`)

| Tool | Input | Allowed when | Side effects | Hints |
|---|---|---|---|---|
| `set_music` | `{project, id, track_id}` | Not caption-locked or publishing. No `track` job open. An Instagram song must be in the cache and have a preview. | Queues `track`: a PC mixes the song in, then re-uploads | destructive: no |
| `make_formats` | `{project, id, ratios: ["1x1","4x5","2x3","16x9"]}` | no `formats` job open | Queues `formats` | idempotent |
| `set_auto_replies` | `{project, id, custom?, comments?, dm?}` | any; `comments`/`dm` need `custom` on | `meta.replies` | idempotent |
| `set_ai_label` | `{project, id, value: bool}` | not caption-locked or publishing | `meta.is_ai_generated` | idempotent |
| `link_posted_by_hand` | `{project, id, media_id}` | NEEDS_APPROVAL, APPROVED, QUEUED, PAUSED, FAILED, MANUAL_HANDOFF. The media is a recent unlinked post. | Links the IG post (`linkByHand`). → PUBLISHED | idempotent (same id) |
| `remove_from_instagram` | `{project, id, confirm: true}` | live with an `ig_media_id` | Graph DELETE, journaled. → REMOVED | **destructive**, openWorld |
| `delete_video` | `{project, id, confirm: true}` | Not caption-locked, no job running | Deletes the R2 files, the files, the formats and the row | **destructive** |

### 5.3 Week (`POST /<c>/week`, `prepareWeek()`)

| Tool | Input | Allowed when | Side effects | Hints |
|---|---|---|---|---|
| `prepare_week` | `{project, week?: "YYYY-Www" (default next), instructions?, engine?}` | No plan job open for that week | Queues `plan` | destructive: no |
| `continue_week` | `{project, week?}` | Week failed, or limit reset, or some videos failed. Not while paused (no-op). | Queues `plan` with no instructions: the batch keeps its own. UI names: Try again, Continue now, Re-run the k failed. | idempotent |
| `set_auto_prepare` | `{project, on: bool}` | any | `grants.week_prep.auto` | idempotent |

### 5.4 Calendar and new videos

| Tool | Input | Allowed when | Side effects | Hints |
|---|---|---|---|---|
| `move_video` | `{project, id, at?: ISO \| day?: "YYYY-MM-DD" \| swap_with?: id}` | movable | `OPS.move`. Refused for a past or taken slot, or a day with no slot left. | idempotent |
| `new_video` | `{project, at: slot ISO, prompt, engine?}` | `at` is a future publishing slot that is free | Books the slot. Queues `produce`. | destructive: no |
| `upload_video` | `{project, at, file_url \| upload_id, name}` | as `new_video`; `.mp4`/`.mov`-type name | Row → NEEDS_APPROVAL. Queues `spec`. See Q5 for how the file gets in. | destructive: no |

### 5.5 Settings

| Tool | Input | Allowed when | Side effects | Hints |
|---|---|---|---|---|
| `set_post_times` | `{project, times: ["HH:MM"], tz_offset_min}` | 1–6 times, distinct | `grants.slots` (UTC) | idempotent |
| `set_auto_reply` | `{project, comments?, dm?}` | any | `grants.auto_reply` | idempotent |
| `set_emergency_stop` | `{project, on: bool}` | any | Stops all publishing for the client | **destructive** when `on:false` (publishing resumes) |
| `sync_instagram` | `{project}` | Instagram connected; publisher lease free | Pickup run: finds posts made by hand, marks removed reels | openWorld |
| `rotate_muse_key` | `{project}` | any | A new Muse key; the old one dies. Returns the new key once, as the page shows it. | destructive |
| `upload_followers_export` | `{project, file}` | any | `/audience/upload`. See Q5. | |

### 5.6 Setup (`POST /<c>/setup`, `setupPost()`)

| Tool | Input | Allowed when | Side effects |
|---|---|---|---|
| `save_setup` | `{project, industry?, summary?, links?, …}` | setup | Saves the intake |
| `add_source` / `remove_source` | `{project, url \| file}` / `{project, index}` | setup | Intake sources |
| `start_study` | `{project}` | setup; needs industry and summary | Queues `learn` |
| `import_research` | `{project, file}` | setup; `.md/.txt/.pdf`, ≤25 MB | Replaces the last research file. Queues `learn`. |
| `stop_study` / `retry_study` | `{project}` | learning (retry not while paused) | Stop → setup / new `learn` job |
| `answer_questions` | `{project, answers: {question: answer}}` | review, active | The `draft` action: answers are kept |
| `save_industry_file` | `{project, short?, long?}` | review, active | `applyFile` |
| `approve_setup` | `{project}` | review | → active (**destructive: no**, but one-way) |
| `study_again` | `{project}` | review | Queues `learn` with the answers |
| `request_study_changes` | `{project, changes}` | review | Queues `learn` with the note |
| `export_setup` | `{project}` | any | Read: the whole file (`/setup/export`) |

### 5.7 Account and admin

| Tool | Input | Allowed when | Side effects | Hints |
|---|---|---|---|---|
| `connect_instagram` | `{project}` | member | Returns the `/connect/<client>` URL; the user finishes it in a browser (Facebook Login) | |
| `disconnect_instagram` | `{project, confirm: true}` | member | `/account/disconnect`; scheduled videos wait | **destructive** |
| `admin_invite` | `{email, admin?}` | admin | `users` row | |
| `admin_remove_user` | `{user_id, confirm: true}` | admin, not self | Deletes the user, memberships and hosts | **destructive** |
| `admin_add_member` / `admin_drop_member` | `{user_id, project}` | admin | memberships | drop: destructive |
| `admin_create_client` | `{id, name}` | admin | New client at `setup` | |

Deliberately left out: Sign out (`/auth/logout`), the PC setup file (`/pc/setup.cmd`, a Windows
download), and avatar and music file uploads from a PC.

---

## 6. Safety, logging and preview links

- **Confirmation:** destructive tools need `confirm: true` in the input where noted, besides the
  annotation. The hints are only hints, and the MCP spec tells clients to treat a server's
  annotations as untrusted.
- **Idempotency:** state-only tools are no-ops when already in the target state (as `pause` and
  `revoke` are today). Tools that queue jobs reuse an open job: `insertJob` already returns the
  open one for the same kind and payload when the kind is in `ONCE_KINDS` (plan, auto, produce,
  revise, track, learn); the other kinds are guarded by their handler's own "job open" check. `approve_video`, `prepare_week`, `new_video` and
  `upload_video` take an optional `idempotency_key`, kept 24 h in D1.
- **Logged as done via Claude:** add `via TEXT` to `journal` (`'web' | 'claude' | 'pc' | 'cron'`,
  default `'web'`). Every MCP action writes `by = users.id, via = 'claude'`, including actions
  whose handler writes no journal row today (caption edits, music, toggles, settings).
  `get_activity` and the video history show "via Claude".
- **Preview links:** `preview_url` is `/p/<client>/<slot>/<kind>?exp=<ms>&sig=<hmac>`, an HMAC
  over `client|slot|kind|sha|exp` with a new Worker secret, valid about 1 h, no sign-in. It serves
  `video`, `story` or `cover` from R2 with Range support (the existing `serve()`).
  - It is not the `/ig/<key>` address Instagram fetches from: that one lasts until publishing,
    and leaking it would leak the publish file.
  - A video that is live (its R2 file deleted after publishing) has no preview. `get_video`
    returns the permalink instead.
- **Rate:** reuse the Free-plan budgets (`budget.ts`). `sync_instagram` keeps its publisher lease.

## 7. Gaps found while taking the inventory

- **G1–G4. Fixed in #123:** NEEDS_INPUT reads "QA failed"; FAILED reads "Publish failed" with
  Try again (`retry_publish`); MANUAL_HANDOFF reads "Post by hand" with Link and Edit, no
  Approve; a video with no file anywhere reads "Waiting for the file", and approve is refused.
- **G5. Page handlers return redirects.** Each `decide()`/`act()` branch needs a data-returning
  core so the page and the tool share it. This is the main implementation cost.

## 8. Decisions (were open questions)

- **Q1.** claude.ai registers by DCR or CIMD; this server offers DCR (`/oauth/register`). Claude's
  redirect is `https://claude.ai/api/mcp/auth_callback`; PKCE S256 is required (Claude's connector
  authentication docs).
- **Q2.** Grants live in KV (`OAUTH_KV`), as the library needs: one write per sign-in and per hourly
  refresh, inside the Free plan's 1,000 writes a day.
- **Q3.** One grant covers every project the user is a member of; each call still checks membership.
- **Q4.** Claude may publish (see the decision at the top).
- **Q5.** Files come by an https link Tachyon downloads (`file_url`, 100 MB at most).
- **Q6.** `rotate_muse_key` returns the new key; the journal does not keep it.
- **Q7.** Admin tools are included, for users who are admins (`admin_list` added).
- **Q8.** Preview links last 1 h, signed with `PREVIEW_SECRET` over client, slot, kind, R2 key and
  expiry; each fetch is a normal R2 read.
