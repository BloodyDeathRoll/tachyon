// The Tachyon MCP server (docs/MCP-SPEC.md): Claude in the Claude app does what a signed-in user
// does on the web app. Streamable HTTP at /mcp, one JSON response per POST, no session: a tool
// call is one Worker request. The OAuth layer in src/oauth.ts says who the user is.
//
// Every action tool goes through the page's own handler (src/pages/index.ts `pages`), with the
// form the page's button sends: the same checks, state changes and jobs, no second copy. The
// `MCP` flag on the env makes a refusal come back as the HttpError (the page would draw it), and
// marks the journal rows the action writes `via = 'claude'`. Each call also writes one journal row
// of its own, `mcp.<tool>`, so an action that journals nothing on the web is on record too.

import { clientRow, iso, journal, journalOutcome, posts, type Ctx, type PostRow } from "./db.ts";
import type { Fetcher } from "./graph.ts";
import { HttpError } from "./http.ts";
import { latestJobs, limitOf, pausedUntil, pcDown, working, type JobRow } from "./jobs.ts";
import { clientsOf, member, type UserRow } from "./members.ts";
import { keyInfo, newKey } from "./muse.ts";
import { igAudio } from "./audio.ts";
import { pages } from "./pages/index.ts";
import { metas, videos } from "./pages/insights.ts";
import { nextWeek } from "./pages/overview.ts";
import { slots as slotTimes } from "./pages/schedule.ts";
import { fileText, intakeOf, LONG, parseShort, SHORT, STAGES } from "./pages/setup.ts";
import {
  CAPTION_LOCKED, ENGINES, fileSlots, LIVE, mediaLatest, MOVABLE, NO_DELETE, NO_FILE, parse, parseJson, publishing, tagFor, titleOf,
  type ClientInfo, type Json, type Page,
} from "./pages/shell.ts";
import { HAND_FROM } from "./pickup.ts";
import { candidates, graphFor, library, load, making, type Slot } from "./pages/video.ts";
import { TRANSITIONS } from "./state.ts";

export const PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]; // newest first: the spec's current version, then the legacy ones Claude may still use
const SERVER = { name: "tachyon", title: "Tachyon", version: "1.0.0" };
const MAX_FETCH = 100 * 1024 * 1024; // a file Claude hands over by URL (upload_video, import_research, the followers export)
const PREVIEW_MS = 3600_000; // a preview link lives an hour (docs/MCP-SPEC.md §6)

export interface McpEnv {
  DB: D1Database;
  MEDIA: R2Bucket;
  TOKEN_SECRET: string;
  PREVIEW_SECRET?: string;
}

/** One tool call's world: who, where, when. */
interface T {
  env: McpEnv;
  ctx: ExecutionContext;
  user: UserRow;
  now: number;
  origin: string;
  fetcher: Fetcher;
}

type Args = Record<string, unknown>;
type Schema = Record<string, unknown>;
interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Schema;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run: (t: T, a: Args) => Promise<unknown>;
}

/** A refusal: the tool result says why, as the page's banner would. */
class ToolError extends Error {
  code: string;
  constructor(code: string, detail: string) {
    super(detail);
    this.code = code;
  }
}

// ── inputs ───────────────────────────────────────────────────────────────────

const ID = /^[\w-]{1,64}$/;
const S = (description: string, extra: Schema = {}): Schema => ({ type: "string", description, ...extra });
const B = (description: string): Schema => ({ type: "boolean", description });
const PROJECT = S("The project (client) id, from list_projects, e.g. \"rosa\".", { pattern: "^[\\w-]{1,64}$" });
const VIDEO = S("The video id (its slot id), from list_videos, e.g. \"2026-w52-03\".", { pattern: "^[\\w-]{1,64}$" });
const CONFIRM = { type: "boolean", const: true, description: "Must be true: this cannot be undone." };

function obj(props: Record<string, Schema>, required: string[] = []): Schema {
  return { type: "object", properties: props, required, additionalProperties: false };
}

function str(a: Args, k: string, { required = true, max = 4000 } = {}): string {
  const v = a[k];
  if (v === undefined || v === null || v === "") {
    if (required) throw new ToolError("input", `${k} is required`);
    return "";
  }
  if (typeof v !== "string") throw new ToolError("input", `${k} must be a string`);
  if (v.length > max) throw new ToolError("input", `${k} is longer than ${max} characters`);
  return v;
}

function idOf(a: Args, k: string): string {
  const v = str(a, k, { max: 64 });
  if (!ID.test(v)) throw new ToolError("input", `${k} is not an id`);
  return v;
}

function bool(a: Args, k: string): boolean | undefined {
  const v = a[k];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new ToolError("input", `${k} must be true or false`);
  return v;
}

function confirmed(a: Args): void {
  if (a.confirm !== true) throw new ToolError("confirm", "this cannot be undone: call again with confirm: true");
}

// ── the page context and the page handlers ───────────────────────────────────

/** The member's page context for a project: the same as the web page builds. */
async function pageFor(t: T, project: string): Promise<Page> {
  await member(t.env, t.user, project);
  const c: Ctx = { env: t.env, client: project, by: t.user.id, now: t.now, via: "claude" };
  const client = (await clientRow(c)) as unknown as ClientInfo;
  return { env: { ...t.env, MCP: true }, c, user: t.user, client, nav: [], now: t.now };
}

/** The page's own handler for a form POST (or a GET): ok, or the HttpError it refused with. */
async function viaPage(t: T, method: string, path: string, body?: URLSearchParams | FormData | ReadableStream | null, headers: Record<string, string> = {}): Promise<Response> {
  const url = new URL(path, t.origin);
  const init: RequestInit = { method, headers, body: body ?? undefined };
  if (body instanceof ReadableStream) (init as { duplex?: string }).duplex = "half";
  const req = new Request(url, init);
  const res = await pages(req, { ...t.env, MCP: true } as Page["env"], t.ctx, t.user, url, t.now, t.fetcher);
  if (!res) throw new ToolError("not_found", `no such page: ${path}`);
  if (res.status >= 400) {
    let detail = `refused (${res.status})`;
    try {
      const j = (await res.clone().json()) as { error?: string; detail?: string };
      detail = j.detail ?? j.error ?? detail;
    } catch {
      // an HTML page: the status says enough
    }
    throw new ToolError(String(res.status), detail);
  }
  return res;
}

function form(fields: Record<string, string | string[] | number | boolean | undefined | null>): URLSearchParams {
  const f = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const x of v) f.append(k, x);
    else f.set(k, typeof v === "boolean" ? (v ? "1" : "0") : String(v));
  }
  return f;
}

/** A file Claude hands over: an https URL Tachyon fetches (docs/MCP-SPEC.md Q5). */
async function fetchFile(t: T, url: string, name: string): Promise<File> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ToolError("file_url", "file_url is not a link");
  }
  if (u.protocol !== "https:") throw new ToolError("file_url", "file_url must be an https link");
  const r = await t.fetcher(u.href);
  if (!r.ok) throw new ToolError("file_url", `could not fetch file_url: HTTP ${r.status}`);
  const len = Number(r.headers.get("Content-Length") ?? "0");
  if (len > MAX_FETCH) throw new ToolError("file_url", `the file is larger than ${MAX_FETCH / 1024 / 1024} MB`);
  const buf = await r.arrayBuffer();
  if (buf.byteLength > MAX_FETCH) throw new ToolError("file_url", `the file is larger than ${MAX_FETCH / 1024 / 1024} MB`);
  return new File([buf], name || u.pathname.split("/").pop() || "file", { type: r.headers.get("Content-Type") ?? "application/octet-stream" });
}

// ── what a video can do now (the page's buttons) ─────────────────────────────

interface Facts {
  row: PostRow;
  jobs: Record<string, JobRow>;
  meta: Json;
  hasFile: boolean; // in R2 or on a PC
  caption: boolean;
  paused: boolean; // Claude's limit
  now: number;
}

/** The action tools whose checks pass now: the buttons the video page draws. */
export function actionsFor(f: Facts): string[] {
  const { row, jobs, meta, now } = f;
  const st = row.state;
  const out: string[] = [];
  const mk = making(jobs);
  const busy = working(mk);
  const engine = ((meta.film ?? {}) as Json).engine;
  const editable = engine === "html" || engine === "remotion";
  const locked = CAPTION_LOCKED.has(st) || Boolean(row.published_at);
  const pub = publishing(row, now);
  const tag = tagFor(row, jobs, f.hasFile ? new Set([row.slot_id]) : new Set());
  if (!busy && (st === "NEEDS_APPROVAL" || st === "NEEDS_INPUT") && f.hasFile && tag?.[0] !== NO_FILE) {
    out.push("approve_video", "regenerate_video");
    if (editable) out.push("request_revision");
  }
  if (tag?.[0] === "Failed" && mk && mk.kind !== "pc" && !f.paused) out.push("retry_job");
  if (st === "FAILED") out.push("retry_publish");
  if (st === "MANUAL_HANDOFF" && editable) out.push("request_revision");
  if (["APPROVED", "QUEUED", "PAUSED"].includes(st)) out.push("revoke_approval");
  if (st === "APPROVED" || st === "QUEUED") out.push("publish_now");
  if ((st === "APPROVED" || st === "QUEUED") && !pub) out.push("pause_video");
  if (st === "PAUSED") out.push("resume_video");
  if (MOVABLE.has(st) && !pub && !LIVE.has(st)) out.push("set_custom_time", "move_video");
  if (!locked) {
    out.push("edit_caption", "edit_first_comment");
    if (!f.caption && !working(jobs.caption) && (row.r2_key || f.hasFile)) out.push("generate_caption");
  }
  if (!locked && !pub && !working(jobs.track)) out.push("set_music");
  if (!working(jobs.formats) && (row.r2_key || f.hasFile)) out.push("make_formats");
  out.push("set_auto_replies");
  if (!locked && !pub) out.push("set_ai_label");
  if (HAND_FROM.has(st)) out.push("link_posted_by_hand");
  if (LIVE.has(st) && row.ig_media_id) out.push("remove_from_instagram");
  if (!NO_DELETE.has(st) && !busy) out.push("delete_video");
  return [...new Set(out)];
}

function jobView(j: JobRow | undefined): Json | null {
  if (!j) return null;
  const r = parseJson(j.result);
  const err = j.state === "failed" ? (typeof r.error === "string" ? r.error : j.result ?? "") : undefined;
  return { kind: j.kind, state: j.state, ...(err ? { error: String(err).slice(0, 500) } : {}), updated_at: iso(j.updated_at) };
}

function needsAction(label: string | undefined): boolean {
  return ["Needs approval", "Failed", "QA failed", "Publish failed", "Post by hand"].includes(label ?? "");
}

/** A video as list_videos shows it. */
function summary(f: Facts, label: [string, string] | null): Json {
  const { row, meta, jobs } = f;
  return {
    id: row.slot_id,
    title: titleOf(row, meta),
    state: row.state,
    label: label?.[0] ?? "Not on the plan",
    stage: label?.[1] ?? "busy",
    scheduled_at: row.scheduled_at,
    published_at: row.published_at,
    updated_at: typeof row.updated_at === "number" ? iso(row.updated_at) : row.updated_at ?? null,
    needs_action: needsAction(label?.[0]),
    available_actions: actionsFor(f),
    qa_verdict: (meta.qa as Json | undefined)?.verdict ?? null,
    job: jobView(making(jobs)),
  };
}

async function slotFacts(t: T, p: Page, slot: string): Promise<{ s: Slot; f: Facts; label: [string, string] | null }> {
  let s: Slot;
  try {
    s = await load(p, slot);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) throw new ToolError("not_found", `no video ${slot} in ${p.client.id}`);
    throw e;
  }
  const hasFile = Boolean(s.row.r2_key) || s.host !== null;
  const f: Facts = { row: s.row, jobs: s.jobs, meta: s.meta, hasFile, caption: Boolean(s.caption), paused: Boolean(s.paused), now: t.now };
  return { s, f, label: tagFor(s.row, s.jobs, new Set(s.host !== null ? [slot] : [])) };
}

// ── preview links (docs/MCP-SPEC.md §6) ──────────────────────────────────────

const enc = new TextEncoder();

async function sign(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const KINDS: Record<string, { col: "r2_key" | "story_key" | "cover_key"; type: string }> = {
  video: { col: "r2_key", type: "video/mp4" },
  story: { col: "story_key", type: "video/mp4" },
  cover: { col: "cover_key", type: "image/jpeg" },
};

async function previewUrl(t: T, client: string, slot: string, kind: string, key: string | null | undefined): Promise<string | null> {
  if (!key || !t.env.PREVIEW_SECRET) return null;
  const exp = t.now + PREVIEW_MS;
  const sig = await sign(t.env.PREVIEW_SECRET, `${client}|${slot}|${kind}|${key}|${exp}`);
  return `${t.origin}/p/${client}/${slot}/${kind}?exp=${exp}&sig=${sig}`;
}

/** GET /p/<client>/<slot>/<kind>?exp&sig: a preview link, no sign-in, until it expires. */
export async function previewFile(req: Request, env: McpEnv, parts: string[], now: number, serve: (req: Request, bucket: R2Bucket, key: string, type: string) => Promise<Response>): Promise<Response> {
  const [client, slot, kind] = parts;
  const url = new URL(req.url);
  const exp = Number(url.searchParams.get("exp"));
  const sig = url.searchParams.get("sig") ?? "";
  const k = kind ? KINDS[kind] : undefined;
  if (!client || !slot || !k || !ID.test(client) || !ID.test(slot) || !env.PREVIEW_SECRET || !Number.isFinite(exp) || exp < now || !/^[0-9a-f]{64}$/.test(sig)) throw new HttpError(404, "not found");
  const row = await env.DB.prepare(`SELECT ${k.col} AS key FROM posts WHERE client = ? AND slot_id = ?`).bind(client, slot).first<{ key: string | null }>();
  if (!row?.key) throw new HttpError(404, "not found");
  const want = await sign(env.PREVIEW_SECRET, `${client}|${slot}|${kind}|${row.key}|${exp}`);
  // constant time: compare the two MACs under a throwaway key
  const tk = (await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])) as CryptoKey;
  const mac = await crypto.subtle.sign("HMAC", tk, enc.encode(want));
  if (!(await crypto.subtle.verify("HMAC", tk, mac, enc.encode(sig)))) throw new HttpError(404, "not found");
  return serve(req, env.MEDIA, row.key, k.type);
}

// ── read tools ───────────────────────────────────────────────────────────────

const STATE_INFO: Record<string, [string, string]> = {
  IDEA: ["Slot booked, nothing written", "Not on the plan"],
  BRIEFED: ["Brief written", "In production"],
  SCRIPTED: ["Film written, waiting to render", "In production"],
  RENDERED: ["Rendered, waiting for QA", "In production"],
  QA: ["Automatic QA running", "In production"],
  NEEDS_APPROVAL: ["Ready, waiting for a human", "Needs approval"],
  NEEDS_INPUT: ["QA failed twice; a human decides", "QA failed"],
  APPROVED: ["Approved, has a slot", "Scheduled"],
  QUEUED: ["Waiting for its time; the cron publishes it", "Scheduled"],
  PAUSED: ["Held off Instagram", "Paused"],
  PUBLISHING: ["Instagram publish in progress", "Scheduled (Publishing…)"],
  PUBLISHED: ["Live on Instagram", "Live"],
  MEASURING: ["Live, insights being collected", "Live"],
  ANALYZED: ["Live, insights final", "Live"],
  REJECTED: ["Sent back with a note (re-render), or replaced", "Re-rendering while the job runs"],
  FAILED: ["Publishing failed once", "Publish failed"],
  MANUAL_HANDOFF: ["Publishing failed twice: post by hand, then link", "Post by hand"],
  REMOVED: ["Deleted from Instagram", "Removed"],
};

/** The action tools a state can allow (some also need a file, an editable film, no job running…). */
const STATE_ACTIONS: Record<string, string[]> = {
  IDEA: ["move_video", "set_custom_time", "edit_caption", "delete_video"],
  BRIEFED: ["move_video", "set_custom_time", "edit_caption", "retry_job", "delete_video"],
  SCRIPTED: ["move_video", "set_custom_time", "edit_caption", "retry_job", "delete_video"],
  RENDERED: ["move_video", "set_custom_time", "edit_caption", "delete_video"],
  QA: ["move_video", "set_custom_time", "edit_caption", "delete_video"],
  NEEDS_APPROVAL: ["approve_video", "request_revision", "regenerate_video", "retry_job", "move_video", "set_custom_time", "edit_caption", "generate_caption", "set_music", "link_posted_by_hand", "delete_video"],
  NEEDS_INPUT: ["approve_video", "request_revision", "regenerate_video", "move_video", "set_custom_time", "edit_caption", "set_music", "delete_video"],
  APPROVED: ["revoke_approval", "publish_now", "pause_video", "move_video", "set_custom_time", "edit_caption", "set_music", "link_posted_by_hand", "delete_video"],
  QUEUED: ["revoke_approval", "publish_now", "pause_video", "move_video", "set_custom_time", "edit_caption", "set_music", "link_posted_by_hand", "delete_video"],
  PAUSED: ["revoke_approval", "resume_video", "move_video", "set_custom_time", "edit_caption", "set_music", "link_posted_by_hand", "delete_video"],
  PUBLISHING: [],
  PUBLISHED: ["remove_from_instagram"],
  MEASURING: ["remove_from_instagram"],
  ANALYZED: ["remove_from_instagram"],
  REJECTED: ["retry_job", "move_video", "set_custom_time", "edit_caption", "delete_video"],
  FAILED: ["retry_publish", "link_posted_by_hand", "edit_caption", "delete_video"],
  MANUAL_HANDOFF: ["link_posted_by_hand", "request_revision"],
  REMOVED: [],
};

function statuses(): Json {
  return {
    video_states: Object.entries(STATE_INFO).map(([state, [meaning, label]]) => ({
      state, meaning, label, next: [...(TRANSITIONS[state] ?? [])], actions: STATE_ACTIONS[state] ?? [],
    })),
    label_overrides: [
      { label: "In production", when: "a produce job is running" },
      { label: "Re-rendering", when: "a revise or PC render job is running" },
      { label: "Failed", when: "the newest make job failed on a REJECTED, BRIEFED, SCRIPTED or NEEDS_APPROVAL video", actions: ["retry_job"] },
      { label: NO_FILE, when: "NEEDS_APPROVAL or NEEDS_INPUT, but the file is neither online nor on a PC", actions: [] },
    ],
    job_states: ["queued", "running", "done", "failed"],
    job_kinds: ["plan", "auto", "produce", "revise", "formats", "track", "caption", "upload", "spec", "learn", "pc", "voice"],
    claude_limit: "A failed job whose result says \"Claude limit reached:\" pauses the project until the reset: no retry_job, continue_week or retry_study until then.",
    week_states: [
      { state: "none", shows: "N videos", actions: ["prepare_week"] },
      { state: "queued|running", shows: "Planning the week…", actions: [] },
      { state: "done", shows: "X of N ready, k failed", actions: ["continue_week (when any failed, not paused)"] },
      { state: "limit, before the reset", shows: "Paused: Claude's session limit", actions: [] },
      { state: "limit, after the reset", shows: "The limit has reset", actions: ["continue_week"] },
      { state: "failed", shows: "The week stopped: <reason>", actions: ["continue_week (not while paused)"] },
    ],
    project_states: [
      { state: "setup", actions: ["save_setup", "add_source", "remove_source", "start_study", "import_research"] },
      { state: "learning", actions: ["stop_study", "retry_study"] },
      { state: "review", actions: ["save_industry_file", "answer_questions", "approve_setup", "study_again", "request_study_changes"] },
      { state: "active", actions: ["save_industry_file", "answer_questions", "export_setup", "and every video, week and settings tool"] },
    ],
  };
}

async function listProjects(t: T): Promise<Json> {
  const ids = await clientsOf(t.env, t.user);
  if (!ids.length) return { projects: [] };
  const rows = (await t.env.DB.prepare(`SELECT id, name, status, ig_username, token_enc IS NOT NULL AS connected, emergency_stop FROM clients WHERE id IN (${ids.map(() => "?").join(", ")}) ORDER BY name`).bind(...ids).all<Json>()).results;
  const out: Json[] = [];
  for (const r of rows) {
    const down = await pcDown(t.env.DB, String(r.id), t.now);
    out.push({ id: r.id, name: r.name, status: r.status, ig_username: r.ig_username, connected: Boolean(r.connected), emergency_stop: Boolean(r.emergency_stop), pc_down: down ? true : false });
  }
  return { projects: out };
}

async function listVideos(t: T, a: Args): Promise<Json> {
  const p = await pageFor(t, idOf(a, "project"));
  const status = str(a, "status", { required: false, max: 40 });
  const week = str(a, "week", { required: false, max: 8 });
  if (week && !/^\d{4}-W\d{2}$/.test(week)) throw new ToolError("input", "week is YYYY-Www");
  const limit = Math.min(Math.max(Number(a.limit ?? 50) || 50, 1), 50);
  const offset = Math.max(Number(a.cursor ?? 0) || 0, 0);
  const [all, jobs, files, meta, caps, paused] = await Promise.all([
    posts(p.c, null),
    latestJobs(t.env.DB, p.client.id),
    fileSlots(t.env.DB, p.client.id),
    metas(p.c),
    t.env.DB.prepare("SELECT slot_id FROM post_files WHERE client = ? AND name = 'caption.txt' AND trim(text) != ''").bind(p.client.id).all<{ slot_id: string }>(),
    pausedUntil(t.env.DB, p.client.id, t.now),
  ]);
  const withCap = new Set(caps.results.map((r) => r.slot_id));
  let rows = all.map((row) => {
    const j = jobs.get(row.slot_id) ?? {};
    const label = tagFor(row, j, files);
    const f: Facts = { row, jobs: j, meta: meta.get(row.slot_id) ?? {}, hasFile: Boolean(row.r2_key) || files.has(row.slot_id), caption: withCap.has(row.slot_id), paused: Boolean(paused), now: t.now };
    return { row, f, label };
  });
  if (status) rows = rows.filter((x) => x.row.state === status.toUpperCase() || x.label?.[0].toLowerCase() === status.toLowerCase());
  if (week) rows = rows.filter((x) => x.row.slot_id.startsWith(`${week.toLowerCase()}-`));
  const key = (r: PostRow) => parse(r.published_at || r.scheduled_at) ?? 0;
  rows.sort((x, y) => key(y.row) - key(x.row) || y.row.slot_id.localeCompare(x.row.slot_id));
  const page = rows.slice(offset, offset + limit);
  return { videos: page.map((x) => summary(x.f, x.label)), total: rows.length, cursor: offset + limit < rows.length ? String(offset + limit) : null };
}

async function getVideo(t: T, a: Args): Promise<Json> {
  const p = await pageFor(t, idOf(a, "project"));
  const slot = idOf(a, "id");
  const { s, f, label } = await slotFacts(t, p, slot);
  const m = s.meta;
  const hist = (await t.env.DB.prepare("SELECT ts, action, intent, outcome, by, via FROM journal WHERE client = ? AND target = ? ORDER BY id DESC LIMIT 50").bind(p.client.id, slot).all<Json>()).results;
  const [perf] = s.row.published_at ? await mediaLatest(p.c, slot) : [null];
  const track = (m.track ?? null) as Json | null;
  const replies = (m.replies ?? {}) as Json;
  return {
    ...summary(f, label),
    permalink: s.row.permalink,
    engine: ((m.film ?? {}) as Json).engine ?? m.source ?? null,
    brief: m.brief ?? null,
    hook: m.hook ?? null,
    angle: m.angle ?? null,
    caption: s.caption,
    first_comment: s.first,
    meta: Object.fromEntries(["title", "pillar", "angle", "cta", "theme", "duration_s", "story", "source", "plan", "voiceover"].filter((k) => k in m).map((k) => [k, m[k]])),
    qa: m.qa ?? null,
    file: { online: Boolean(s.row.r2_key), on_pc: s.host, story: Boolean(s.row.story_key) },
    note: s.row.note ?? null,
    history: hist.map((h) => ({ ts: h.ts, action: h.action, intent: parseJson(h.intent as string), outcome: h.outcome ? parseJson(h.outcome as string) : null, by: h.by, via: h.via ?? "web" })),
    jobs: Object.fromEntries(Object.entries(s.jobs).map(([k, j]) => [k, jobView(j)])),
    music: track ? { id: track.id ?? null, title: track.title ?? null, artist: track.artist ?? null } : null,
    replies: { custom: Boolean(replies.custom), comments: Boolean(replies.comments), dm: Boolean(replies.dm) },
    ai_label: Boolean(m.is_ai_generated),
    formats: s.formats,
    paused: s.paused ? { said: s.paused.said, until: iso(s.paused.until) } : null,
    thumbnail_url: await previewUrl(t, p.client.id, slot, "cover", s.row.cover_key),
    preview_url: await previewUrl(t, p.client.id, slot, "video", s.row.r2_key),
    story_preview_url: await previewUrl(t, p.client.id, slot, "story", s.row.story_key as string | null | undefined),
    preview_expires_at: t.env.PREVIEW_SECRET && (s.row.r2_key || s.row.cover_key) ? iso(t.now + PREVIEW_MS) : null,
    page_url: `${t.origin}/${p.client.id}/v/${slot}`,
    performance: perf,
  };
}

async function getActivity(t: T, a: Args): Promise<Json> {
  const p = await pageFor(t, idOf(a, "project"));
  const since = str(a, "since", { required: false, max: 40 });
  const from = since ? parse(since) : t.now - 24 * 3600_000;
  if (from === null) throw new ToolError("input", "since is an ISO time");
  const limit = Math.min(Math.max(Number(a.limit ?? 100) || 100, 1), 200);
  const [jr, jb] = await Promise.all([
    t.env.DB.prepare("SELECT ts, action, target, intent, by, via FROM journal WHERE client = ? AND ts > ? ORDER BY ts DESC LIMIT ?").bind(p.client.id, iso(from), limit).all<Json>(),
    t.env.DB.prepare("SELECT id, kind, slot_id, state, result, by, updated_at FROM jobs WHERE client = ? AND updated_at > ? ORDER BY updated_at DESC LIMIT ?").bind(p.client.id, from, limit).all<Json>(),
  ]);
  const ev: Json[] = [
    ...jr.results.map((r) => {
      const i = parseJson(r.intent as string);
      const sum = r.action === "post.state" ? `${i.from ?? "?"} → ${i.to ?? "?"}${i.note ? `: ${String(i.note).slice(0, 200)}` : ""}` : String(r.action);
      return { ts: r.ts, kind: r.action, video: r.target ?? null, summary: sum, by: r.by, via: r.via ?? "web" };
    }),
    ...jb.results.map((r) => ({
      ts: iso(Number(r.updated_at)), kind: `job.${r.kind}`, video: r.slot_id ?? null,
      summary: `${r.kind} job ${r.state}${r.state === "failed" ? `: ${String(parseJson(r.result as string).error ?? r.result ?? "").slice(0, 200)}` : ""}`, by: r.by, via: null,
    })),
  ].sort((x, y) => String(y.ts).localeCompare(String(x.ts))).slice(0, limit);
  return { events: ev, next_since: ev.length ? ev[0]!.ts : iso(from) };
}

async function getOverview(t: T, a: Args): Promise<Json> {
  const p = await pageFor(t, idOf(a, "project"));
  const wk = str(a, "week", { required: false, max: 8 }) || nextWeek(t.now);
  const [all, jobs, files, paused, down] = await Promise.all([posts(p.c, null), latestJobs(t.env.DB, p.client.id), fileSlots(t.env.DB, p.client.id), pausedUntil(t.env.DB, p.client.id, t.now), pcDown(t.env.DB, p.client.id, t.now)]);
  const plan = jobs.get("")?.plan;
  const mine = plan && (parseJson(plan.payload).argv as string[] | undefined)?.[3] === wk ? plan : undefined;
  const planned = all.filter((r) => r.slot_id.startsWith(`${wk.toLowerCase()}-`) && r.state !== "REJECTED");
  const counts: Record<string, number> = {};
  for (const r of planned) {
    const l = tagFor(r, jobs.get(r.slot_id), files)?.[0] ?? "Not on the plan";
    counts[l] = (counts[l] ?? 0) + 1;
  }
  const lim = limitOf(mine);
  const toApprove = all.filter((r) => tagFor(r, jobs.get(r.slot_id), files)?.[1] === "need").length;
  return {
    project: { id: p.client.id, name: p.client.name, status: p.client.status, connected: p.client.connected, emergency_stop: Boolean(p.client.emergency_stop) },
    week: {
      week: wk,
      job: jobView(mine),
      limit: lim ? { said: lim.said, resumes_at: iso(lim.until) } : null,
      videos: planned.length,
      by_label: counts,
      auto_prepare: Boolean(((p.client.grants.week_prep ?? {}) as Json).auto),
    },
    to_approve: toApprove,
    paused: paused ? { said: paused.said, until: iso(paused.until) } : null,
    pc_down: down ?? null,
  };
}

async function getCalendar(t: T, a: Args): Promise<Json> {
  const p = await pageFor(t, idOf(a, "project"));
  const from = str(a, "from", { required: false, max: 40 });
  const to = str(a, "to", { required: false, max: 40 });
  const f = from ? parse(from) : t.now - 7 * 86400_000;
  const e = to ? parse(to) : t.now + 21 * 86400_000;
  if (f === null || e === null) throw new ToolError("input", "from and to are ISO times");
  const all = await posts(p.c, null);
  const meta = await metas(p.c);
  const items = all.filter((r) => {
    const at = parse(r.published_at || r.scheduled_at);
    return at !== null && at >= f && at <= e;
  }).map((r) => ({ id: r.slot_id, title: titleOf(r, meta.get(r.slot_id) ?? {}), state: r.state, at: r.published_at || r.scheduled_at }));
  items.sort((x, y) => String(x.at).localeCompare(String(y.at)));
  return { publishing_times_utc: slotTimes(p.client.grants), from: iso(f), to: iso(e), videos: items };
}

async function getInsights(t: T, a: Args): Promise<Json> {
  const p = await pageFor(t, idOf(a, "project"));
  const all = await posts(p.c, null);
  const vs = await videos(p.c, all, await metas(p.c));
  const days = Math.min(Math.max(Number(a.days ?? 28) || 28, 1), 365);
  const cutoff = t.now - days * 86400_000;
  const acct = (await t.env.DB.prepare("SELECT source, window, collected_at, metrics FROM metric_snapshots WHERE client = ? AND post_id IS NULL ORDER BY collected_at DESC LIMIT 30").bind(p.client.id).all<Json>()).results;
  const fol = await t.env.DB.prepare("SELECT taken_at, n_followers AS followers, n_following AS following FROM follower_snapshots WHERE client = ? ORDER BY taken_at DESC LIMIT 1").bind(p.client.id).first<Json>();
  return {
    days,
    videos: vs.filter((v) => v.at >= cutoff).map((v) => ({ id: v.slot, title: v.title, published_at: iso(v.at), pillar: v.pillar, engine: v.engine, views: v.views, reach: v.reach, skip_rate: v.skip, interactions: v.inter })),
    account: acct.map((r) => ({ source: r.source, window: r.window, collected_at: r.collected_at, metrics: parseJson(r.metrics as string) })),
    followers: fol ?? null,
    page_url: `${t.origin}/${p.client.id}/insights`,
  };
}

async function listMusic(t: T, a: Args): Promise<Json> {
  const p = await pageFor(t, idOf(a, "project"));
  const source = str(a, "source", { required: false, max: 20 }) || "library";
  const q = str(a, "query", { required: false, max: 100 });
  if (source === "instagram") {
    const r = await igAudio(t.env as never, p.client.id, q || null);
    const j = (await r.json()) as Json;
    if (!r.ok) throw new ToolError(String(r.status), String(j.detail ?? j.error ?? "Instagram music is not reachable"));
    const tracks = (Array.isArray(j.tracks) ? j.tracks : []) as Json[];
    return { source, tracks: tracks.map((x) => ({ id: x.id, title: x.title, artist: x.artist ?? null, duration: x.duration ?? null, usable: Boolean(x.preview) })) };
  }
  const lib = await library(p);
  const ql = q.toLowerCase();
  const tracks = lib.tracks.filter((x) => !ql || `${x.title} ${x.artist ?? ""} ${x.mood ?? ""}`.toLowerCase().includes(ql));
  return { source: "library", tracks: tracks.slice(0, 200).map((x) => ({ id: x.id, title: x.title, artist: x.artist ?? null, mood: x.mood ?? null, duration: x.duration ?? null, usable: true })) };
}

async function byhandCandidates(t: T, a: Args): Promise<Json> {
  const p = await pageFor(t, idOf(a, "project"));
  const slot = idOf(a, "id");
  const { s } = await slotFacts(t, p, slot);
  const rows = await candidates(p, await graphFor(p, t.fetcher));
  const words = new Set(s.caption.toLowerCase().match(/[a-z]{4,}/g) ?? []);
  const score = (c: Json) => (String(c.caption ?? "").toLowerCase().match(/[a-z]{4,}/g) ?? []).filter((w) => words.has(w)).length;
  const best = rows.length && words.size && Math.max(...rows.map(score)) ? rows.reduce((x, y) => (score(y) > score(x) ? y : x)).id : null;
  return { candidates: rows.map((c) => ({ media_id: String(c.id), timestamp: c.timestamp ?? null, caption: c.caption ?? null, permalink: c.permalink ?? null, best_match: c.id === best })) };
}

async function getSettings(t: T, a: Args): Promise<Json> {
  const p = await pageFor(t, idOf(a, "project"));
  const g = p.client.grants;
  const k = await keyInfo(t.env.DB, p.client.id);
  return {
    publishing_times_utc: slotTimes(g),
    auto_reply: { comments: Boolean(((g.auto_reply ?? {}) as Json).comments), dm: Boolean(((g.auto_reply ?? {}) as Json).dm) },
    emergency_stop: Boolean(p.client.emergency_stop),
    week_prep: g.week_prep ?? null,
    instagram: { connected: p.client.connected, username: p.client.ig_username, token_expires: p.client.token_expires ? iso(p.client.token_expires) : null },
    muse_key: { exists: Boolean(k), created_at: k ? iso(k.created_at) : null, used_at: k?.used_at ? iso(k.used_at) : null },
  };
}

async function getSetup(t: T, a: Args): Promise<Json> {
  const p = await pageFor(t, idOf(a, "project"));
  const i = await intakeOf(p);
  const [short, long, learn] = await Promise.all([
    fileText(p, SHORT), fileText(p, LONG),
    t.env.DB.prepare("SELECT * FROM jobs WHERE client = ? AND kind = 'learn' ORDER BY id DESC LIMIT 1").bind(p.client.id).first<JobRow>(),
  ]);
  const sh = parseShort(short?.text ?? "");
  return {
    status: p.client.status,
    intake: { industry: i.industry, summary: i.summary, notes: i.notes, sources: i.sources.map((x, n) => ({ index: n, type: x.type, url: x.url ?? null, file: x.file ?? null, note: x.note ?? null, research: Boolean(x.research) })) },
    stages: STAGES.map(([id, name, what]) => ({ id, name, what })),
    study_job: jobView(learn ?? undefined),
    progress: learn ? parseJson(learn.result).stage ?? null : null,
    industry_file: { short: short ? { line: sh.line, tiles: sh.tiles } : null, long: long?.text ?? null },
    open_questions: sh.questions,
    answers: i.answers,
  };
}

async function listPcs(t: T): Promise<Json> {
  const rows = (await t.env.DB.prepare("SELECT id, name, clients, caps, last_seen FROM hosts WHERE user = ? ORDER BY last_seen DESC").bind(t.user.id).all<Json>()).results;
  return { pcs: rows.map((h) => ({ id: h.id, name: h.name, clients: parseList(h.clients), last_seen: iso(Number(h.last_seen)), up: t.now - Number(h.last_seen) < 5 * 60_000 })) };
}

function parseList(v: unknown): string[] {
  try {
    const x = JSON.parse(String(v ?? "[]"));
    return Array.isArray(x) ? x.map(String) : [];
  } catch {
    return String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  }
}

// ── action tools ─────────────────────────────────────────────────────────────

/** A video action: the page's POST, then the video as it now is. */
async function videoAction(t: T, a: Args, action: string, fields: Record<string, string | string[] | undefined>): Promise<Json> {
  const project = idOf(a, "project");
  const slot = idOf(a, "id");
  await member(t.env, t.user, project);
  await viaPage(t, "POST", `/${project}/v/${slot}/${action}`, form(fields));
  return { ok: true, video: await videoNow(t, project, slot) };
}

async function videoNow(t: T, project: string, slot: string): Promise<Json | null> {
  try {
    const p = await pageFor(t, project);
    const { f, label } = await slotFacts(t, p, slot);
    return summary(f, label);
  } catch (e) {
    if (e instanceof ToolError && e.code === "not_found") return null; // deleted
    throw e;
  }
}

const decide = (action: string, extra: (a: Args) => Record<string, string | undefined> = () => ({})) => (t: T, a: Args) => videoAction(t, a, "decide", { action, ...extra(a) });

/** "2026-12-24T18:30:00+02:00" → the page's custom-time fields: the UTC wall time, offset 0. */
function utcFields(at: string): { at: string; tz: string } {
  const ms = parse(at);
  if (ms === null || !/[zZ]|[+-]\d{2}:?\d{2}$/.test(at)) throw new ToolError("input", "at is an ISO time with its offset, e.g. 2026-12-24T18:30:00+02:00");
  return { at: new Date(ms).toISOString().slice(0, 16), tz: "0" };
}

async function projectPost(t: T, a: Args, path: string, fields: URLSearchParams | FormData, headers: Record<string, string> = {}): Promise<Response> {
  const project = idOf(a, "project");
  await member(t.env, t.user, project);
  return viaPage(t, "POST", `/${project}${path}`, fields, headers);
}

/** A setup form keeps every field the page shows: the ones not given stay as they are. */
async function setupForm(t: T, project: string, action: string, a: Args = {}): Promise<FormData> {
  const p = await pageFor(t, project);
  const i = await intakeOf(p);
  const f = new FormData();
  f.set("action", action);
  f.set("industry", a.industry === undefined ? i.industry : str(a, "industry", { max: 120, required: false }));
  f.set("summary", a.summary === undefined ? i.summary : str(a, "summary", { max: 2000, required: false }));
  f.set("notes", a.notes === undefined ? i.notes : str(a, "notes", { max: 4000, required: false }));
  return f;
}

async function setupPost(t: T, a: Args, f: FormData): Promise<Json> {
  const project = idOf(a, "project");
  await member(t.env, t.user, project);
  await viaPage(t, "POST", `/${project}/setup`, f);
  return { ok: true, setup: await getSetup(t, { project }) };
}

const tools: Tool[] = [];
function tool(name: string, title: string, description: string, props: Record<string, Schema>, required: string[], annotations: Tool["annotations"], run: Tool["run"]): void {
  tools.push({ name, title, description, inputSchema: obj(props, required), annotations, run });
}
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const W = (o: Partial<Tool["annotations"]> = {}) => ({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, ...o });
const P = { project: PROJECT };
const PV = { project: PROJECT, id: VIDEO };

// reads
tool("list_projects", "List projects", "The projects (Instagram clients) this user can work on: id, name, setup status, Instagram account, whether a PC is answering.", {}, [], RO, (t) => listProjects(t));
tool("list_statuses", "List statuses", "Every status in Tachyon: each video state with its meaning, its label on the web app, the states it can move to and the action tools it allows; the week, job and project states.", {}, [], RO, async () => statuses());
tool("list_videos", "List videos", "A project's videos, newest first, with their state, label, what needs a human, and the action tools allowed right now (available_actions).", { ...P, status: S("Filter: a state (e.g. NEEDS_APPROVAL) or a label (e.g. \"Needs approval\", \"Scheduled\", \"Live\")."), week: S("Filter: an ISO week, e.g. 2026-W52."), cursor: S("From a previous call's cursor."), limit: { type: "integer", minimum: 1, maximum: 50 } }, ["project"], RO, listVideos);
tool("get_video", "Get video", "One video in full: script and caption, state and history (who did what, via the web or Claude), jobs, music, toggles, available actions, and signed preview links for the video and its cover that play without sign-in for about an hour.", PV, ["project", "id"], RO, getVideo);
tool("get_activity", "Get activity", "What happened in a project since a time: state changes, publishes, actions (and whether they were done via Claude) and job updates. Poll with next_since.", { ...P, since: S("ISO time; default 24 hours ago."), limit: { type: "integer", minimum: 1, maximum: 200 } }, ["project"], RO, getActivity);
tool("get_overview", "Get overview", "The Overview page as data: the week's plan state, its videos by label, how many need approval, Claude's limit pause, whether the PC is answering.", { ...P, week: S("ISO week, default next week.") }, ["project"], RO, getOverview);
tool("get_calendar", "Get calendar", "The publishing times (UTC) and the videos placed between two times (default: last week to three weeks ahead).", { ...P, from: S("ISO time."), to: S("ISO time.") }, ["project"], RO, getCalendar);
tool("get_insights", "Get insights", "Per-video performance (views, reach, likes, watch time…) for videos published in the last N days, the account snapshots and the latest follower count.", { ...P, days: { type: "integer", minimum: 1, maximum: 365 } }, ["project"], RO, getInsights);
tool("list_music", "List music", "Songs for set_music: the project's library, or Instagram's music search (usable is false for an Instagram song with no downloadable preview).", { ...P, source: S("library or instagram.", { enum: ["library", "instagram"] }), query: S("Search words.") }, ["project"], { ...RO, openWorldHint: true }, listMusic);
tool("list_byhand_candidates", "List posts to link", "Recent Instagram posts not yet linked to a video, for link_posted_by_hand; best_match is the one whose caption matches the video's.", PV, ["project", "id"], { ...RO, openWorldHint: true }, byhandCandidates);
tool("get_settings", "Get settings", "A project's settings: publishing times, auto-replies, the emergency stop, automatic week prep, the Instagram connection, the Muse key's dates (never the key).", P, ["project"], RO, getSettings);
tool("get_setup", "Get setup", "A project's setup: status, the business and its sources, the study's progress, the industry file (short and long), the open questions and the answers so far.", P, ["project"], RO, getSetup);
tool("list_pcs", "List PCs", "This user's PCs that make the videos: name, projects, last seen, whether it is answering.", {}, [], RO, (t) => listPcs(t));
tool("export_setup", "Export setup", "The whole research file of a project, as the Export button downloads it.", P, ["project"], RO, async (t, a) => {
  const project = idOf(a, "project");
  await member(t.env, t.user, project);
  const r = await viaPage(t, "GET", `/${project}/setup/export`);
  return { file: await r.text() };
});

// 5.1 review a video
tool("approve_video", "Approve video", "Approve a video waiting for review (NEEDS_APPROVAL or QA failed): it takes its calendar slot (or the next free one) and goes out at that time. Optionally save the caption with it.", { ...PV, note: S("A note kept with the approval."), caption: S("The caption to save with the approval.", { maxLength: 2200 }) }, ["project", "id"], W(), (t, a) => videoAction(t, a, "decide", { action: "approve", notes: str(a, "note", { required: false, max: 2000 }) || undefined, ...(a.caption !== undefined ? { caption: str(a, "caption", { required: false, max: 2200 }) } : {}) }));
tool("request_revision", "Request revision", "Send a video back with notes: a PC edits the film and renders it again (the web app's Edit → Update). Needs a Claude or Remotion film.", { ...PV, instructions: S("What should change.", { maxLength: 2000 }) }, ["project", "id", "instructions"], W(), decide("reject", (a) => ({ notes: str(a, "instructions", { max: 2000 }) })));
tool("regenerate_video", "Generate a new video", "Replace a video waiting for review with a brand new one from a prompt (the web app's Generate new). The current cut is deleted.", { ...PV, prompt: S("What the new video should be.", { maxLength: 2000 }), engine: S("Engine.", { enum: Object.keys(ENGINES) }), confirm: CONFIRM }, ["project", "id", "prompt", "confirm"], W({ destructiveHint: true }), (t, a) => {
  confirmed(a);
  return videoAction(t, a, "decide", { action: "generate", prompt: str(a, "prompt", { max: 2000 }), engine: str(a, "engine", { required: false, max: 20 }) || "html" });
});
tool("retry_job", "Re-run", "Run a video's failed make or edit job again (the web app's Re-run). Does nothing while Claude's limit pauses the project.", PV, ["project", "id"], W({ idempotentHint: true }), decide("retry"));
tool("retry_publish", "Reschedule a failed publish", "A video whose publish failed once: put it back on the schedule, at the next free publishing time (the web app's Schedule it for ...). It never goes out now.", { ...PV, confirm: CONFIRM }, ["project", "id", "confirm"], W({ destructiveHint: true, openWorldHint: true }), (t, a) => {
  confirmed(a);
  return videoAction(t, a, "decide", { action: "retry_publish" });
});
tool("revoke_approval", "Take approval back", "Take an approval back to keep editing: the video stays off Instagram until it is approved again (the web app's Edit on an approved video).", PV, ["project", "id"], W({ idempotentHint: true }), decide("revoke"));
tool("publish_now", "Publish now", "Publish an approved video to Instagram now: its slot moves to now and it goes out within a minute.", { ...PV, confirm: CONFIRM }, ["project", "id", "confirm"], W({ destructiveHint: true, openWorldHint: true }), (t, a) => {
  confirmed(a);
  return videoAction(t, a, "decide", { action: "publish_now" });
});
tool("pause_video", "Pause", "Hold an approved video off Instagram.", PV, ["project", "id"], W({ idempotentHint: true }), decide("pause"));
tool("resume_video", "Resume", "Release a paused video. If its time has passed it goes out now.", { ...PV, confirm: { type: "boolean", description: "Needed (true) when its time has passed: it would publish now." } }, ["project", "id"], W({ destructiveHint: true, openWorldHint: true }), async (t, a) => {
  const project = idOf(a, "project");
  const slot = idOf(a, "id");
  const p = await pageFor(t, project);
  const { s } = await slotFacts(t, p, slot);
  if ((parse(s.row.scheduled_at) ?? 0) <= t.now && a.confirm !== true) throw new ToolError("confirm", "its time has passed, so it would publish now: call again with confirm: true");
  return videoAction(t, a, "decide", { action: "resume" });
});
tool("set_custom_time", "Set a custom time", "Move a video to any future time (not only a publishing slot). Refused for a past or taken time.", { ...PV, at: S("ISO time with its offset, e.g. 2026-12-24T18:30:00+02:00.") }, ["project", "id", "at"], W({ idempotentHint: true }), (t, a) => videoAction(t, a, "decide", { action: "custom", ...utcFields(str(a, "at", { max: 40 })) }));
tool("edit_caption", "Edit caption", "Replace the post text (up to 2200 characters). Locked once it is publishing or live.", { ...PV, caption: S("The new caption.", { maxLength: 2200 }) }, ["project", "id", "caption"], W({ idempotentHint: true }), decide("caption", (a) => ({ caption: str(a, "caption", { required: false, max: 2200 }) })));
tool("edit_first_comment", "Edit first comment", "Replace the first comment posted under the video (up to 2200 characters).", { ...PV, text: S("The comment; empty for none.", { maxLength: 2200 }) }, ["project", "id", "text"], W({ idempotentHint: true }), decide("first_comment", (a) => ({ first_comment: str(a, "text", { required: false, max: 2200 }) })));
tool("generate_caption", "Generate caption", "Ask a PC to write the caption for a video that has none.", PV, ["project", "id"], W({ idempotentHint: true }), decide("gencaption"));

// 5.2 video options
tool("set_music", "Set music", "Put a song on a video (a track id from list_music): a PC mixes it in and sends the new cut up.", { ...PV, track_id: S("From list_music.") }, ["project", "id", "track_id"], W(), (t, a) => videoAction(t, a, "track", { track: str(a, "track_id", { max: 300 }) }));
tool("make_formats", "Make other formats", "Ask a PC to lay out and render the video in other aspect ratios.", { ...PV, ratios: { type: "array", items: { type: "string", enum: ["1x1", "4x5", "2x3", "16x9"] }, minItems: 1 } }, ["project", "id", "ratios"], W({ idempotentHint: true }), (t, a) => {
  const r = Array.isArray(a.ratios) ? a.ratios.map(String) : [];
  if (!r.length) throw new ToolError("input", "ratios: at least one of 1x1, 4x5, 2x3, 16x9");
  return videoAction(t, a, "formats", { r });
});
tool("set_auto_replies", "Set this video's auto-replies", "Override the project's auto-replies for one video: custom on, then comments and dm on or off.", { ...PV, custom: B("Use this video's own setting."), comments: B("Reply to comments."), dm: B("Reply to messages.") }, ["project", "id"], W({ idempotentHint: true }), async (t, a) => {
  const c = bool(a, "custom");
  let out: Json = {};
  if (c !== undefined) out = await videoAction(t, a, "replies", { custom: c ? "1" : "0" });
  const kw: Record<string, string> = {};
  for (const k of ["comments", "dm"]) {
    const v = bool(a, k);
    if (v !== undefined) kw[k] = v ? "1" : "0";
  }
  if (Object.keys(kw).length) out = await videoAction(t, a, "replies", kw);
  if (c === undefined && !Object.keys(kw).length) throw new ToolError("input", "nothing to change");
  return out;
});
tool("set_ai_label", "Set the AI label", "Mark the post as made with AI on Instagram, or not.", { ...PV, value: B("Label it as AI-made.") }, ["project", "id", "value"], W({ idempotentHint: true }), (t, a) => videoAction(t, a, "ailabel", { value: bool(a, "value") ? "1" : "0" }));
tool("link_posted_by_hand", "Link a post made by hand", "Link a post made by hand in the Instagram app to this video (a media_id from list_byhand_candidates), so it is tracked as live.", { ...PV, media_id: S("From list_byhand_candidates.") }, ["project", "id", "media_id"], W({ idempotentHint: true, openWorldHint: true }), (t, a) => videoAction(t, a, "byhand", { media: str(a, "media_id", { max: 64 }) }));
tool("remove_from_instagram", "Remove from Instagram", "Delete a live reel from Instagram. It cannot be undone.", { ...PV, confirm: CONFIRM }, ["project", "id", "confirm"], W({ destructiveHint: true, openWorldHint: true }), (t, a) => {
  confirmed(a);
  return videoAction(t, a, "remove", {});
});
tool("delete_video", "Delete video", "Delete a video that is not on Instagram: its files, text and slot. It cannot be undone.", { ...PV, confirm: CONFIRM }, ["project", "id", "confirm"], W({ destructiveHint: true }), (t, a) => {
  confirmed(a);
  return videoAction(t, a, "delete", {});
});

// 5.3 the week
tool("prepare_week", "Prepare a week", "Ask a PC to plan and make a week of videos (the Overview's Prepare next week).", { ...P, week: S("ISO week, default next week."), instructions: S("What this week should be about.", { maxLength: 4000 }), engine: S("Engine.", { enum: Object.keys(ENGINES) }) }, ["project"], W(), async (t, a) => {
  const week = str(a, "week", { required: false, max: 8 }) || nextWeek(t.now);
  if (!/^\d{4}-W\d{2}$/.test(week)) throw new ToolError("input", "week is YYYY-Www");
  await projectPost(t, a, "/week", form({ week, instructions: str(a, "instructions", { required: false, max: 4000 }), engine: str(a, "engine", { required: false, max: 20 }) || undefined }));
  return { ok: true, overview: await getOverview(t, { project: a.project, week }) };
});
tool("continue_week", "Continue the week", "Pick a stopped week up where it stopped: after Claude's limit has reset, after a failure, or to re-run the failed videos. Does nothing while the limit still pauses it.", { ...P, week: S("ISO week, default next week.") }, ["project"], W({ idempotentHint: true }), async (t, a) => {
  const week = str(a, "week", { required: false, max: 8 }) || nextWeek(t.now);
  if (!/^\d{4}-W\d{2}$/.test(week)) throw new ToolError("input", "week is YYYY-Www");
  await projectPost(t, a, "/week", form({ action: "continue", week }));
  return { ok: true, overview: await getOverview(t, { project: a.project, week }) };
});
tool("set_auto_prepare", "Prepare automatically", "Turn the automatic weekly preparation on or off.", { ...P, on: B("On or off.") }, ["project", "on"], W({ idempotentHint: true }), async (t, a) => {
  await projectPost(t, a, "/week", form({ action: "auto", value: bool(a, "on") ? "1" : "0" }));
  return { ok: true };
});

// 5.4 calendar and new videos
tool("move_video", "Move video", "Move a video to another publishing slot (at), the first free slot of a day (day), or swap it with another video (swap_with).", { ...PV, at: S("ISO time of a slot."), day: S("YYYY-MM-DD."), swap_with: VIDEO }, ["project", "id"], W({ idempotentHint: true }), async (t, a) => {
  const at = str(a, "at", { required: false, max: 40 });
  const day = str(a, "day", { required: false, max: 10 });
  const swap = a.swap_with ? idOf(a, "swap_with") : "";
  if (!at && !day && !swap) throw new ToolError("input", "give at, day or swap_with");
  const atUtc = at ? (() => {
    const ms = parse(at);
    if (ms === null) throw new ToolError("input", "at is an ISO time");
    return iso(ms);
  })() : undefined;
  await projectPost(t, a, "/move", form({ slot: idOf(a, "id"), swap: swap || undefined, at: atUtc, day: day || undefined }));
  return { ok: true, video: await videoNow(t, idOf(a, "project"), idOf(a, "id")) };
});
tool("new_video", "New video", "Book a free publishing slot and ask a PC to make a video from a prompt.", { ...P, at: S("ISO time of a free future slot (see get_calendar)."), prompt: S("What the video should be; empty lets Claude pick.", { maxLength: 2000 }), engine: S("Engine.", { enum: Object.keys(ENGINES) }) }, ["project", "at"], W(), async (t, a) => {
  const ms = parse(str(a, "at", { max: 40 }));
  if (ms === null) throw new ToolError("input", "at is an ISO time");
  const r = await projectPost(t, a, "/new", form({ at: iso(ms), prompt: str(a, "prompt", { required: false, max: 2000 }), engine: str(a, "engine", { required: false, max: 20 }) || undefined }));
  const slot = (r.headers.get("Location") ?? "").split("/").pop() ?? "";
  return { ok: true, video: ID.test(slot) ? await videoNow(t, idOf(a, "project"), slot) : null };
});
tool("upload_video", "Upload video", "Add a finished video file (an https link Tachyon downloads) on a free slot: it waits for approval once a PC has checked the file.", { ...P, at: S("ISO time of a free future slot."), file_url: S("An https link to the .mp4 or .mov file."), name: S("File name, e.g. reel.mp4.") }, ["project", "at", "file_url"], W(), async (t, a) => {
  const ms = parse(str(a, "at", { max: 40 }));
  if (ms === null) throw new ToolError("input", "at is an ISO time");
  const file = await fetchFile(t, str(a, "file_url", { max: 2000 }), str(a, "name", { required: false, max: 120 }));
  const project = idOf(a, "project");
  await member(t.env, t.user, project);
  const q = new URLSearchParams({ at: iso(ms), name: file.name });
  const r = await viaPage(t, "POST", `/${project}/new/upload?${q}`, file.stream(), { "Content-Type": file.type || "video/mp4", "Content-Length": String(file.size) });
  const slot = (r.headers.get("Location") ?? "").split("/").pop() ?? "";
  return { ok: true, video: ID.test(slot) ? await videoNow(t, project, slot) : null };
});

// 5.5 settings
tool("set_post_times", "Set publishing times", "Set the daily publishing times (1 to 6), in the given zone.", { ...P, times: { type: "array", items: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" }, minItems: 1, maxItems: 6 }, tz_offset_min: { type: "integer", description: "Minutes to add to the local time to get UTC (JavaScript's getTimezoneOffset; Israel in winter is -120). Default 0: the times are UTC." } }, ["project", "times"], W({ idempotentHint: true }), async (t, a) => {
  const times = Array.isArray(a.times) ? a.times.map(String) : [];
  await projectPost(t, a, "/schedule", form({ t: times, tz: String(Number(a.tz_offset_min ?? 0) || 0) }));
  return { ok: true, settings: await getSettings(t, { project: a.project }) };
});
tool("set_auto_reply", "Set auto-replies", "Turn the project's automatic replies to comments and to messages on or off.", { ...P, comments: B("Reply to comments."), dm: B("Reply to messages.") }, ["project"], W({ idempotentHint: true }), async (t, a) => {
  let n = 0;
  for (const k of ["comments", "dm"]) {
    const v = bool(a, k);
    if (v === undefined) continue;
    await projectPost(t, a, "/flag", form({ flag: `auto_reply.${k}`, value: v ? "1" : "0" }));
    n++;
  }
  if (!n) throw new ToolError("input", "nothing to change");
  return { ok: true, settings: await getSettings(t, { project: a.project }) };
});
tool("set_emergency_stop", "Emergency stop", "Stop all publishing for the project (on), or let it publish again (off: scheduled videos go out).", { ...P, on: B("Stop publishing."), confirm: { type: "boolean", description: "Needed (true) to turn it off: publishing resumes." } }, ["project", "on"], W({ destructiveHint: true, openWorldHint: true, idempotentHint: true }), async (t, a) => {
  const on = bool(a, "on");
  if (on === false && a.confirm !== true) throw new ToolError("confirm", "turning it off lets scheduled videos publish: call again with confirm: true");
  await projectPost(t, a, "/flag", form({ flag: "emergency_stop", value: on ? "1" : "0" }));
  return { ok: true, settings: await getSettings(t, { project: a.project }) };
});
tool("sync_instagram", "Sync with Instagram", "Find posts made by hand in the Instagram app and reels removed there, now (the Overview's Sync videos).", P, ["project"], W({ openWorldHint: true, idempotentHint: true }), async (t, a) => {
  const r = await projectPost(t, a, "/sync", form({}));
  const synced = new URL(r.headers.get("Location") ?? "/", t.origin).searchParams.get("synced") ?? "";
  if (synced === "err") throw new ToolError("instagram", "Instagram did not answer: try again later");
  const [found, removed] = synced.split("-").map(Number);
  return { ok: true, linked: found ?? 0, other: removed ?? 0 };
});
tool("rotate_muse_key", "New Muse key", "Make a new key for the project's Muse agent and return it (shown once). The old key stops working.", { ...P, confirm: CONFIRM }, ["project", "confirm"], W({ destructiveHint: true }), async (t, a) => {
  confirmed(a);
  const p = await pageFor(t, idOf(a, "project"));
  if (p.client.status !== "active") throw new ToolError("409", "the project is still being set up");
  const key = await newKey(p.c);
  return { ok: true, key, note: "Shown once: give it to the Muse agent now." };
});
tool("upload_followers_export", "Upload the followers export", "Load Instagram's \"Followers and following\" JSON export (an https link Tachyon downloads) to see who dropped.", { ...P, file_url: S("An https link to the JSON file.") }, ["project", "file_url"], W(), async (t, a) => {
  const file = await fetchFile(t, str(a, "file_url", { max: 2000 }), "followers.json");
  const f = new FormData();
  f.set("file", file);
  await projectPost(t, a, "/audience/upload", f);
  return { ok: true };
});

// 5.6 setup
tool("save_setup", "Save the business", "Save a project's business details while it is being set up (fields not given stay as they are).", { ...P, industry: S("The industry.", { maxLength: 120 }), summary: S("What the business is.", { maxLength: 2000 }), notes: S("Notes.", { maxLength: 4000 }) }, ["project"], W({ idempotentHint: true }), async (t, a) => setupPost(t, a, await setupForm(t, idOf(a, "project"), "save", a)));
tool("add_source", "Add a source", "Add a link (or a document by https link) for the study to read.", { ...P, url: S("A web page."), type: S("Kind.", { enum: ["Website", "Document", "Reviews", "Competitor", "Other"] }), note: S("A note.", { maxLength: 120 }), file_url: S("An https link to a document instead of a page."), name: S("The document's file name.") }, ["project"], W(), async (t, a) => {
  const f = await setupForm(t, idOf(a, "project"), "add");
  const url = str(a, "url", { required: false, max: 500 });
  const fu = str(a, "file_url", { required: false, max: 2000 });
  if (!url && !fu) throw new ToolError("input", "give url or file_url");
  if (url) {
    f.set("url", url);
    f.set("type", str(a, "type", { required: false, max: 20 }) || "Website");
    f.set("note", str(a, "note", { required: false, max: 120 }));
  }
  if (fu) f.set("file", await fetchFile(t, fu, str(a, "name", { required: false, max: 120 })));
  return setupPost(t, a, f);
});
tool("remove_source", "Remove a source", "Remove a source by its index (from get_setup).", { ...P, index: { type: "integer", minimum: 0 } }, ["project", "index"], W({ destructiveHint: true }), async (t, a) => {
  const n = Number(a.index);
  if (!Number.isInteger(n) || n < 0 || n > 999) throw new ToolError("input", "index is a number from get_setup");
  return setupPost(t, a, await setupForm(t, idOf(a, "project"), `remove:${n}`));
});
tool("start_study", "Start the study", "Start the industry study (needs the industry and a summary).", P, ["project"], W(), async (t, a) => setupPost(t, a, await setupForm(t, idOf(a, "project"), "start")));
tool("import_research", "Import a research file", "Use a finished research file (.md, .txt or .pdf by https link) in place of the study.", { ...P, file_url: S("An https link to the file."), name: S("File name with its extension, e.g. research.md.") }, ["project", "file_url", "name"], W(), async (t, a) => {
  const f = await setupForm(t, idOf(a, "project"), "import");
  f.set("research", await fetchFile(t, str(a, "file_url", { max: 2000 }), str(a, "name", { max: 120 })));
  return setupPost(t, a, f);
});
tool("stop_study", "Stop the study", "Stop a running study: the project goes back to setup.", P, ["project"], W({ destructiveHint: true }), (t, a) => setupPost(t, a, form({ action: "stop" }) as unknown as FormData));
tool("retry_study", "Run the study again", "Start a stopped or failed study again (not while Claude's limit pauses the project).", P, ["project"], W({ idempotentHint: true }), (t, a) => setupPost(t, a, form({ action: "retry" }) as unknown as FormData));
tool("answer_questions", "Answer the open questions", "Answer the study's open questions (question text from get_setup → answer); an empty answer takes one back.", { ...P, answers: { type: "object", additionalProperties: { type: "string", maxLength: 300 } } }, ["project", "answers"], W({ idempotentHint: true }), async (t, a) => {
  const ans = (a.answers ?? {}) as Record<string, unknown>;
  if (typeof ans !== "object" || Array.isArray(ans) || !Object.keys(ans).length) throw new ToolError("input", "answers: {question: answer}");
  const qs = Object.keys(ans);
  await projectPost(t, a, "/setup", form({ action: "draft", dq: qs, da: qs.map((q) => String(ans[q] ?? "")) }));
  return setupPost(t, a, form({ action: "save" }) as unknown as FormData);
});
tool("save_industry_file", "Edit the industry file", "Replace the short file (its line and tiles of points) and/or the long file's sections.", {
  ...P,
  short: { type: "object", properties: { line: { type: "string" }, tiles: { type: "array", items: { type: "object", properties: { title: { type: "string" }, points: { type: "array", items: { type: "string" } } }, required: ["title", "points"] } } }, required: ["tiles"] },
  long: { type: "object", properties: { sections: { type: "array", items: { type: "object", properties: { title: { type: "string" }, body: { type: "string" } }, required: ["title", "body"] } } }, required: ["sections"] },
}, ["project"], W({ idempotentHint: true }), async (t, a) => {
  const sh = a.short as { line?: string; tiles?: { title: string; points: string[] }[] } | undefined;
  const lg = a.long as { sections?: { title: string; body: string }[] } | undefined;
  if (!sh && !lg) throw new ToolError("input", "give short and/or long");
  let out: Json = {};
  if (sh) {
    const tiles = Array.isArray(sh.tiles) ? sh.tiles : [];
    const f: Record<string, string | string[]> = { action: "save", edit: "short", line: String(sh.line ?? ""), tiles: String(tiles.length) };
    tiles.forEach((x, k) => {
      f[`t${k}`] = String(x.title ?? "");
      f[`p${k}`] = (Array.isArray(x.points) ? x.points : []).map(String);
    });
    out = await setupPost(t, a, form(f) as unknown as FormData);
  }
  if (lg) {
    const secs = Array.isArray(lg.sections) ? lg.sections : [];
    const f: Record<string, string> = { action: "save", edit: "long", secs: String(secs.length) };
    secs.forEach((x, k) => {
      f[`lt${k}`] = String(x.title ?? "");
      f[`lb${k}`] = String(x.body ?? "");
    });
    out = await setupPost(t, a, form(f) as unknown as FormData);
  }
  return out;
});
tool("approve_setup", "Approve the setup", "Approve the industry file: the project becomes active and its videos can be made.", P, ["project"], W(), (t, a) => setupPost(t, a, form({ action: "approve" }) as unknown as FormData));
tool("study_again", "Study again", "Run the study again with the answers given so far.", P, ["project"], W(), (t, a) => setupPost(t, a, form({ action: "again" }) as unknown as FormData));
tool("request_study_changes", "Ask for changes", "Run the study again with a note on what to look at again.", { ...P, changes: S("What to look at again.", { maxLength: 2000 }) }, ["project", "changes"], W(), (t, a) => setupPost(t, a, form({ action: "changes", changes: str(a, "changes", { max: 2000 }) }) as unknown as FormData));

// 5.7 account and admin
tool("connect_instagram", "Connect Instagram", "The link that connects (or reconnects) the project's Instagram account: open it in a browser signed in to Tachyon; it goes through Facebook Login.", P, ["project"], RO, async (t, a) => {
  const project = idOf(a, "project");
  await member(t.env, t.user, project);
  return { url: `${t.origin}/connect/${project}` };
});
tool("disconnect_instagram", "Disconnect Instagram", "Forget the project's Instagram connection: nothing publishes until it is connected again.", { ...P, confirm: CONFIRM }, ["project", "confirm"], W({ destructiveHint: true }), async (t, a) => {
  confirmed(a);
  const project = idOf(a, "project");
  await member(t.env, t.user, project);
  await viaPage(t, "POST", "/account/disconnect", form({ client: project }));
  return { ok: true };
});
const admin = async (t: T, kind: string, fields: Record<string, string | undefined>): Promise<Json> => {
  if (!t.user.admin) throw new ToolError("403", "admins only");
  await viaPage(t, "POST", `/admin/${kind}`, form(fields));
  return { ok: true };
};
tool("admin_list", "List members and projects", "Admins: every user with their projects, and every project.", {}, [], RO, async (t) => {
  if (!t.user.admin) throw new ToolError("403", "admins only");
  const users = (await t.env.DB.prepare("SELECT id, email, name, admin, last_seen_at FROM users ORDER BY id").all<Json>()).results;
  const ms = (await t.env.DB.prepare("SELECT user, client FROM memberships").all<{ user: number; client: string }>()).results;
  const cl = (await t.env.DB.prepare("SELECT id, name, status FROM clients ORDER BY name").all<Json>()).results;
  return { users: users.map((u) => ({ ...u, admin: Boolean(u.admin), projects: ms.filter((m) => m.user === u.id).map((m) => m.client) })), projects: cl };
});
tool("admin_invite", "Invite a user", "Admins: invite an email to sign in.", { email: S("Their Google email."), admin: B("Make them an admin.") }, ["email"], W({ idempotentHint: true }), (t, a) => admin(t, "members", { action: "invite", email: str(a, "email", { max: 200 }), admin: bool(a, "admin") ? "1" : undefined }));
tool("admin_remove_user", "Remove a user", "Admins: remove a user, their memberships and PCs. Not yourself.", { user_id: { type: "integer" }, confirm: CONFIRM }, ["user_id", "confirm"], W({ destructiveHint: true }), (t, a) => {
  confirmed(a);
  return admin(t, "members", { action: "remove", id: String(Number(a.user_id)) });
});
tool("admin_add_member", "Add a member", "Admins: give a user a project.", { user_id: { type: "integer" }, project: PROJECT }, ["user_id", "project"], W({ idempotentHint: true }), (t, a) => admin(t, "members", { action: "add", user: String(Number(a.user_id)), client: idOf(a, "project") }));
tool("admin_drop_member", "Drop a member", "Admins: take a project from a user.", { user_id: { type: "integer" }, project: PROJECT }, ["user_id", "project"], W({ destructiveHint: true, idempotentHint: true }), (t, a) => admin(t, "members", { action: "drop", user: String(Number(a.user_id)), client: idOf(a, "project") }));
tool("admin_create_client", "Create a project", "Admins: create a new project (client); it starts at setup.", { id: S("Letters, digits, - and _.", { pattern: "^[\\w-]{1,64}$" }), name: S("Its name.") }, ["id", "name"], W(), (t, a) => admin(t, "clients", { action: "create", id: idOf(a, "id"), name: str(a, "name", { max: 120 }) }));

const BY_NAME = new Map(tools.map((x) => [x.name, x]));
export const TOOL_NAMES = tools.map((x) => x.name);

// ── the protocol: both eras on one endpoint ──────────────────────────────────
// 2026-07-28 (current): no handshake, every request carries its version (the MCP-Protocol-Version
// header and params._meta), Mcp-Method / Mcp-Name headers, server/discover. 2025-11-25 and earlier
// ("legacy"): initialize, then requests. A request's era is its version: the header, else legacy.

const MODERN = "2026-07-28";
const LEGACY = PROTOCOL_VERSIONS.filter((v) => v !== MODERN);
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPS = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const LIST_TTL_MS = 3600_000;

interface Rpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const INSTRUCTIONS = "Tachyon makes and publishes Instagram reels for each project. Start with list_projects, then get_overview or list_videos. "
  + "A video's available_actions are the buttons the web app shows for it now. Tools that publish, delete or cannot be undone need confirm: true. Every action is logged as done via Claude.";

/** An answer: the JSON-RPC body and its HTTP status (the modern era puts errors in the status too). */
interface Out {
  body: Json | null;
  status: number;
}

function rpcError(id: Rpc["id"], code: number, message: string, data?: Json, status = 200): Out {
  return { body: { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } }, status };
}

function ok(id: Rpc["id"], result: Json): Out {
  return { body: { jsonrpc: "2.0", id: id ?? null, result }, status: 200 };
}

async function callTool(t: T, name: string, args: Args): Promise<Json> {
  const tl = BY_NAME.get(name);
  if (!tl) return { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true };
  const project = typeof args.project === "string" && ID.test(args.project) ? args.project : null;
  const target = typeof args.id === "string" && ID.test(args.id) ? args.id : null;
  const write = !tl.annotations.readOnlyHint;
  const c = (client: string): Ctx => ({ env: t.env, client, by: t.user.id, now: t.now, via: "claude" });
  // the call's own row is under its project; an admin's call has none: under "" (no project's activity shows it)
  const logAs = project ?? (write ? "" : null);
  let jid: number | null = null;
  try {
    if (write && logAs !== null) {
      if (project) await member(t.env, t.user, project);
      const logged = Object.fromEntries(Object.entries(args).filter(([k]) => k !== "project" && k !== "id").map(([k, v]) => [k, typeof v === "string" && v.length > 300 ? `${v.slice(0, 300)}…` : v]));
      jid = await journal(c(logAs), `mcp.${name}`, target, logged);
    }
    const out = await tl.run(t, args);
    if (jid !== null && logAs !== null) await journalOutcome(c(logAs), jid, { ok: true });
    // the Muse key is shown once: not kept in the journal's outcome either
    return { content: [{ type: "text", text: JSON.stringify(out, null, 1) }], structuredContent: out as Json, isError: false };
  } catch (e) {
    let code = "internal";
    let detail = "something went wrong";
    if (e instanceof ToolError) [code, detail] = [e.code, e.message];
    else if (e instanceof HttpError) [code, detail] = [String(e.status), e.detail ?? e.message];
    else console.error("mcp", name, e);
    if (jid !== null && logAs !== null) await journalOutcome(c(logAs), jid, { error: code, detail }).catch(() => {});
    return { content: [{ type: "text", text: `Not done (${code}): ${detail}` }], structuredContent: { error: code, detail }, isError: true };
  }
}

function toolList(): Json[] {
  return tools.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations: { title, ...annotations } }));
}

/** A 2025-11-25-or-earlier request (after or with initialize). */
async function legacy(t: T, m: Rpc): Promise<Out> {
  const params = (m.params ?? {}) as Record<string, unknown>;
  switch (m.method) {
    case "initialize": {
      const asked = String(params.protocolVersion ?? "");
      return ok(m.id, {
        protocolVersion: LEGACY.includes(asked) ? asked : LEGACY[0]!,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok(m.id, {});
    case "tools/list":
      return ok(m.id, { tools: toolList() });
    case "tools/call": {
      const args = (params.arguments ?? {}) as Args;
      if (typeof args !== "object" || Array.isArray(args)) return rpcError(m.id, -32602, "arguments must be an object");
      return ok(m.id, await callTool(t, String(params.name ?? ""), args));
    }
    case "resources/list":
      return ok(m.id, { resources: [] });
    case "prompts/list":
      return ok(m.id, { prompts: [] });
    default:
      return rpcError(m.id, -32601, `method not found: ${m.method}`);
  }
}

/** An Mcp-Name value: plain, or the base64 sentinel form =?base64?<b64>?= (decoded before comparing). */
function headerName(v: string): string {
  const b = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(v);
  if (!b) return v;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(b[1]!), (ch) => ch.charCodeAt(0)));
  } catch {
    return "\u0000"; // matches nothing
  }
}

/** A 2026-07-28 request: its _meta and headers are checked, then it is served statelessly. */
async function modern(t: T, m: Rpc, req: Request): Promise<Out> {
  const params = (m.params ?? {}) as Record<string, unknown>;
  const meta = (params._meta ?? {}) as Record<string, unknown>;
  if (typeof meta[META_VERSION] !== "string" || typeof meta[META_CAPS] !== "object" || meta[META_CAPS] === null) {
    return rpcError(m.id, -32602, "params._meta needs the protocol version and the client capabilities", undefined, 400);
  }
  if (meta[META_VERSION] !== MODERN) return rpcError(m.id, -32602, "params._meta's protocol version does not match the MCP-Protocol-Version header", undefined, 400);
  const method = req.headers.get("Mcp-Method");
  if (method === null || method !== m.method) return rpcError(m.id, -32020, "the Mcp-Method header is missing or does not match the request", undefined, 400);
  if (m.method === "tools/call") {
    const nm = req.headers.get("Mcp-Name");
    if (nm === null || headerName(nm) !== String(params.name ?? "")) return rpcError(m.id, -32020, "the Mcp-Name header is missing or does not match the tool name", undefined, 400);
  }
  const info = { [SERVER_INFO]: SERVER };
  switch (m.method) {
    case "server/discover":
      return ok(m.id, {
        resultType: "complete",
        supportedVersions: PROTOCOL_VERSIONS,
        capabilities: { tools: {} },
        instructions: INSTRUCTIONS,
        ttlMs: LIST_TTL_MS,
        cacheScope: "public",
        _meta: info,
      });
    case "tools/list":
      return ok(m.id, { resultType: "complete", tools: toolList(), ttlMs: LIST_TTL_MS, cacheScope: "public", _meta: info });
    case "tools/call": {
      const args = (params.arguments ?? {}) as Args;
      if (typeof args !== "object" || Array.isArray(args)) return rpcError(m.id, -32602, "arguments must be an object", undefined, 400);
      return ok(m.id, { resultType: "complete", ...(await callTool(t, String(params.name ?? ""), args)), _meta: info });
    }
    default:
      return rpcError(m.id, -32601, `method not found: ${m.method}`, undefined, 404);
  }
}

/** POST /mcp (Streamable HTTP, JSON responses, no session). The caller is already authenticated. */
export async function handleMcp(req: Request, env: McpEnv, ctx: ExecutionContext, user: UserRow, now: number, fetcher: Fetcher = fetch): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const send = (o: Out) => new Response(JSON.stringify(o.body), { status: o.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return send(rpcError(null, -32700, "parse error", undefined, 400));
  }
  const t: T = { env, ctx, user, now, origin: new URL(req.url).origin, fetcher };
  const version = req.headers.get("MCP-Protocol-Version");
  if (version !== null && !PROTOCOL_VERSIONS.includes(version)) {
    return send(rpcError((body as Rpc)?.id, -32022, "Unsupported protocol version", { supported: PROTOCOL_VERSIONS, requested: version }, 400));
  }
  const era = version === MODERN ? "modern" : "legacy"; // no header: a legacy client (2025-03-26 sends none)
  const serve = async (m: Rpc): Promise<Out | null> => {
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") return rpcError(m?.id, -32600, "invalid request", undefined, era === "modern" ? 400 : 200);
    if (m.id === undefined) return null; // a notification
    if (m.method === "initialize") return legacy(t, m); // initialize always selects the legacy semantics
    return era === "modern" ? modern(t, m, req) : legacy(t, m);
  };
  if (Array.isArray(body)) {
    if (era === "modern") return send(rpcError(null, -32600, "one request per POST", undefined, 400));
    const outs: Out[] = [];
    for (const m of body) {
      const o = await serve(m as Rpc); // in order, one at a time: two writes in a batch never race
      if (o) outs.push(o);
    }
    return outs.length ? new Response(JSON.stringify(outs.map((o) => o.body)), { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }) : new Response(null, { status: 202 });
  }
  const out = await serve(body as Rpc);
  return out ? send(out) : new Response(null, { status: 202 });
}

export { statuses as _statuses, tools as _tools };
