// The Member Action Center's record: a blocker is something a video waits for, a member's input
// (spoken lines, a closing card) or a fix of ours. One open blocker per root cause: the same
// cause found on another video adds that video to the task instead of making a second task.
// Every row is one client's, and every read and write here is scoped to `c.client`: another
// client's blocker is a 404, whatever id is asked for. There is no deadline: a blocker waits
// until what is missing arrives, and its videos wait with it.
//
// Atomicity as in src/db.ts: a batch is a transaction, and an event row is written only if the
// statement before it changed a row (`changes()`), so the audit trail never names a change that
// lost a race.

import type { Ctx } from "./db.ts";
import { HttpError } from "./http.ts";

export const TYPES = new Set([
  "missing_spoken_lines", "missing_closing_card", "missing_brand_asset", "approval_needed", "missing_link_or_destination", "system_fix",
]);
export const SCOPES = new Set(["account", "batch", "video", "segment"]);
export const ASSIGNEES = new Set(["member", "system", "operator"]);
export const STATUSES = new Set(["open", "submitted", "validating", "resolved", "expired", "escalated"]);
/** A blocker still at work: it blocks its videos. The other two are final. */
export const LIVE = ["open", "submitted", "validating", "escalated"];
export const LIVE_SQL = LIVE.map((s) => `'${s}'`).join(", ");

// from -> to. open -> resolved: its last video's input arrived (settle); validating -> open: the input did not pass.
export const MOVES: Record<string, Set<string>> = {
  open: new Set(["submitted", "escalated", "resolved", "expired"]),
  submitted: new Set(["validating", "open", "escalated", "expired"]),
  validating: new Set(["resolved", "open", "escalated", "expired"]),
  escalated: new Set(["open", "submitted", "resolved", "expired"]),
  resolved: new Set(),
  expired: new Set(),
};

export type Actor = "member" | "operator" | "system";
const ID = /^[\w-]{1,64}$/;
const KEY = /^[\w:.-]{1,96}$/;
const JSON_MAX = 16 * 1024; // a blocker's form fields, rules or one video's context
const VIDEOS_MAX = 90; // videos in one raise
const PARAMS_MAX = 90; // bound parameters per D1 statement, with room for the others

export interface BlockerVideo {
  slot_id: string;
  segment: { start_sec: number; end_sec: number } | null;
  need: Record<string, unknown>; // this video's own context and rules: the hook on screen, the words it must say
  value: unknown; // what was supplied for this video, once it was
  resolved_at: number | null; // set: this blocker no longer blocks the video
  added_at: number;
}

export interface Blocker {
  id: number;
  client: string;
  type: string;
  scope: string;
  scope_key: string;
  fingerprint: string;
  title: string;
  explanation: string;
  fields: unknown[];
  rules: Record<string, unknown>;
  status: string;
  assignee: string;
  resolution: unknown;
  revision: number;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
  videos: BlockerVideo[];
}

export interface BlockerEvent {
  id: number;
  blocker_id: number;
  at: number;
  by: number | null; // users.id; null: the cron
  actor: string;
  what: string; // created | video_added | video_detached | status
  old: string | null;
  new: string | null;
  detail: unknown;
}

export interface Raise {
  type: string;
  scope: string;
  scope_key?: string | null;
  title: string;
  explanation?: string | null;
  fields?: unknown;
  rules?: unknown;
  assignee?: string | null;
  videos?: unknown;
}

interface Row extends Omit<Blocker, "fields" | "rules" | "resolution" | "videos"> {
  fields: string;
  rules: string;
  resolution: string | null;
}

interface VideoRow {
  blocker_id: number;
  slot_id: string;
  start_sec: number | null;
  end_sec: number | null;
  need: string;
  value: string | null;
  resolved_at: number | null;
  added_at: number;
}

const bad = (code: string, detail: string): HttpError => new HttpError(400, code, detail);

function text(v: unknown, name: string, max: number, need = true): string {
  if (v == null && !need) return "";
  if (typeof v !== "string" || (need && !v.trim()) || v.length > max) throw bad(name, `${name} must be text of at most ${max} characters`);
  return v;
}

function jsonOf(v: unknown, name: string, array: boolean): string {
  const given = v ?? (array ? [] : {});
  if (typeof given !== "object" || Array.isArray(given) !== array) throw bad(name, `${name} must be ${array ? "a list" : "an object"}`);
  const s = JSON.stringify(given);
  if (s.length > JSON_MAX) throw bad(name, `${name} is larger than ${JSON_MAX} characters`);
  return s;
}

export function fingerprint(client: string, type: string, scopeKey: string): string {
  return `${client}:${type}:${scopeKey}`;
}

/** The audit row of a change, written only if the statement before it in the batch changed one row. */
function event(c: Ctx, blocker: number, actor: Actor, what: string, old: string | null, now: string | null, detail: unknown): D1PreparedStatement {
  return c.env.DB.prepare("INSERT INTO blocker_events (blocker_id, client, at, by, actor, what, old, new, detail) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1")
    .bind(blocker, c.client, c.now, c.by, actor, what, old, now, detail == null ? null : JSON.stringify(detail));
}

function shape(row: Row, videos: VideoRow[]): Blocker {
  return {
    ...row,
    fields: JSON.parse(row.fields) as unknown[],
    rules: JSON.parse(row.rules) as Record<string, unknown>,
    resolution: row.resolution == null ? null : (JSON.parse(row.resolution) as unknown),
    videos: videos.filter((v) => v.blocker_id === row.id).map((v) => ({
      slot_id: v.slot_id,
      segment: v.start_sec == null || v.end_sec == null ? null : { start_sec: v.start_sec, end_sec: v.end_sec },
      need: JSON.parse(v.need) as Record<string, unknown>,
      value: v.value == null ? null : (JSON.parse(v.value) as unknown),
      resolved_at: v.resolved_at,
      added_at: v.added_at,
    })),
  };
}

async function withVideos(c: Ctx, rows: Row[]): Promise<Blocker[]> {
  if (!rows.length) return [];
  const videos: VideoRow[] = [];
  for (let i = 0; i < rows.length; i += PARAMS_MAX) {   // by the client too: a blocker's videos are its client's
    const ids = rows.slice(i, i + PARAMS_MAX).map((r) => r.id);
    videos.push(...(await c.env.DB.prepare(`SELECT * FROM blocker_videos WHERE client = ? AND blocker_id IN (${ids.map(() => "?").join(",")}) ORDER BY added_at, slot_id`)
      .bind(c.client, ...ids).all<VideoRow>()).results);
  }
  return rows.map((r) => shape(r, videos));
}

/** One blocker of this client with its videos. Another client's id, or none: 404. */
export async function blocker(c: Ctx, id: number): Promise<Blocker> {
  if (!Number.isInteger(id)) throw bad("id", "id must be a whole number");
  const row = await c.env.DB.prepare("SELECT * FROM blockers WHERE id = ? AND client = ?").bind(id, c.client).first<Row>();
  if (!row) throw new HttpError(404, "blocker", `no blocker ${id}`);
  return (await withVideos(c, [row]))[0]!;
}

/** The client's blockers, oldest first. `status`: one status, "live" (the default: still blocking) or "all". */
export async function blockers(c: Ctx, status: string | null = "live"): Promise<Blocker[]> {
  const which = status ?? "live";
  if (which !== "live" && which !== "all" && !STATUSES.has(which)) throw bad("status", `status must be live, all or one of ${[...STATUSES].join(", ")}`);
  const where = which === "all" ? "" : which === "live" ? ` AND status IN (${LIVE_SQL})` : " AND status = ?2";
  const q = c.env.DB.prepare(`SELECT * FROM blockers WHERE client = ?1${where} ORDER BY created_at, id`);
  return withVideos(c, (await (which === "all" || which === "live" ? q.bind(c.client) : q.bind(c.client, which)).all<Row>()).results);
}

/** The client's videos a member's open task holds now: they wait on the member (src/pages/shell.ts tagFor). */
export async function waitingSlots(c: Ctx): Promise<Set<string>> {
  const rows = (await c.env.DB.prepare(
    `SELECT DISTINCT v.slot_id FROM blocker_videos v JOIN blockers b ON b.id = v.blocker_id WHERE v.client = ?1 AND b.client = ?1 AND b.assignee = 'member' AND b.status IN (${LIVE_SQL}) AND v.resolved_at IS NULL`,
  ).bind(c.client).all<{ slot_id: string }>()).results;
  return new Set(rows.map((r) => r.slot_id));
}

/** The live blockers that block this video now. */
export async function blockersOf(c: Ctx, slot: string): Promise<Blocker[]> {
  return (await blockers(c)).filter((b) => b.videos.some((v) => v.slot_id === slot && v.resolved_at == null));
}

/** A blocker's audit trail, oldest first: who, what, when, old, new. */
export async function events(c: Ctx, id: number): Promise<BlockerEvent[]> {
  await blocker(c, id);
  const rows = (await c.env.DB.prepare("SELECT id, blocker_id, at, by, actor, what, old, new, detail FROM blocker_events WHERE blocker_id = ? AND client = ? ORDER BY id")
    .bind(id, c.client).all<Omit<BlockerEvent, "detail"> & { detail: string | null }>()).results;
  return rows.map((r) => ({ ...r, detail: r.detail == null ? null : (JSON.parse(r.detail) as unknown) }));
}

interface NewVideo {
  slot: string;
  start: number | null;
  end: number | null;
  need: string;
}

function videosOf(v: unknown): NewVideo[] {
  if (v == null) return [];
  if (!Array.isArray(v) || v.length > VIDEOS_MAX) throw bad("videos", `videos must be a list of at most ${VIDEOS_MAX}`);
  const out = v.map((x: unknown) => {
    const g = (typeof x === "string" ? { slot_id: x } : x) as { slot_id?: unknown; segment?: { start_sec?: unknown; end_sec?: unknown } | null; need?: unknown } | null;
    if (!g || typeof g !== "object" || typeof g.slot_id !== "string" || !ID.test(g.slot_id)) throw bad("videos", "each video is a slot id or {slot_id, segment, need}");
    let start: number | null = null;
    let end: number | null = null;
    if (g.segment != null) {
      const { start_sec: s, end_sec: e } = g.segment;
      if (typeof s !== "number" || typeof e !== "number" || !Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s) throw bad("segment", "a segment is {start_sec, end_sec}, in seconds, the end after the start");
      [start, end] = [s, e];
    }
    return { slot: g.slot_id, start, end, need: jsonOf(g.need, "need", false) };
  });
  if (new Set(out.map((x) => x.slot)).size !== out.length) throw bad("videos", "a video is named twice");
  return out;
}

/** A blocker for `videos`: a new task, or, when one with the same fingerprint (client, type,
    scope key) is still live, those videos added to it. `created` tells which. */
export async function raise(c: Ctx, given: Raise, actor: Actor = "system"): Promise<{ id: number; created: boolean; blocker: Blocker }> {
  const type = given.type;
  if (typeof type !== "string" || !TYPES.has(type)) throw bad("type", `type must be one of ${[...TYPES].join(", ")}`);
  if (typeof given.scope !== "string" || !SCOPES.has(given.scope)) throw bad("scope", `scope must be one of ${[...SCOPES].join(", ")}`);
  const key = given.scope === "account" ? "account" : given.scope_key;
  if (typeof key !== "string" || !KEY.test(key)) throw bad("scope_key", "scope_key names what is blocked: the week, the slot, or slot:start-end");
  const assignee = given.assignee ?? (type === "system_fix" ? "system" : "member");
  if (!ASSIGNEES.has(assignee)) throw bad("assignee", `assignee must be one of ${[...ASSIGNEES].join(", ")}`);
  const title = text(given.title, "title", 200);
  const explanation = text(given.explanation, "explanation", 2000, false);
  const fields = jsonOf(given.fields, "fields", true);
  const rules = jsonOf(given.rules, "rules", false);
  const videos = videosOf(given.videos);
  if (given.scope !== "account" && !videos.length) throw bad("videos", "a blocker below the account names the videos it blocks");
  if (videos.length) {   // only this client's videos: a slot of another client does not exist here
    const known = new Set((await c.env.DB.prepare(`SELECT slot_id FROM posts WHERE client = ? AND slot_id IN (${videos.map(() => "?").join(",")})`)
      .bind(c.client, ...videos.map((v) => v.slot)).all<{ slot_id: string }>()).results.map((r) => r.slot_id));
    const unknown = videos.find((v) => !known.has(v.slot));
    if (unknown) throw new HttpError(404, "slot", `no post ${unknown.slot}`);
  }
  const fp = fingerprint(c.client, type, key);
  const DB = c.env.DB;
  const mine = `(SELECT id FROM blockers WHERE fingerprint = ? AND client = ? AND status IN (${LIVE_SQL}))`;
  const res = await DB.batch([
    // the partial unique index (schema.sql, blockers_live) makes a second live one of the same cause a no-op
    DB.prepare("INSERT OR IGNORE INTO blockers (client, type, scope, scope_key, fingerprint, title, explanation, fields, rules, assignee, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(c.client, type, given.scope, key, fp, title, explanation, fields, rules, assignee, c.now, c.now),
    DB.prepare(`INSERT INTO blocker_events (blocker_id, client, at, by, actor, what, old, new, detail) SELECT ${mine}, ?, ?, ?, ?, 'created', NULL, 'open', ? WHERE changes() = 1`)
      .bind(fp, c.client, c.client, c.now, c.by, actor, JSON.stringify({ type, scope: given.scope, scope_key: key, assignee })),
    ...videos.flatMap((v) => [
      // a video back on a blocker it was resolved for, or with other needs than before, is linked again
      DB.prepare(
        `INSERT INTO blocker_videos (blocker_id, client, slot_id, start_sec, end_sec, need, added_at) SELECT ${mine}, ?, ?, ?, ?, ?, ?`
        + " ON CONFLICT(blocker_id, slot_id) DO UPDATE SET start_sec = excluded.start_sec, end_sec = excluded.end_sec, need = excluded.need, value = NULL, resolved_at = NULL, added_at = excluded.added_at"
        + " WHERE blocker_videos.resolved_at IS NOT NULL OR blocker_videos.need <> excluded.need OR blocker_videos.start_sec IS NOT excluded.start_sec OR blocker_videos.end_sec IS NOT excluded.end_sec",
      ).bind(fp, c.client, c.client, v.slot, v.start, v.end, v.need, c.now),
      DB.prepare(`INSERT INTO blocker_events (blocker_id, client, at, by, actor, what, old, new, detail) SELECT ${mine}, ?, ?, ?, ?, 'video_added', NULL, ?, NULL WHERE changes() = 1`)
        .bind(fp, c.client, c.client, c.now, c.by, actor, v.slot),
    ]),
  ]);
  const row = await DB.prepare(`SELECT id FROM blockers WHERE fingerprint = ? AND client = ? AND status IN (${LIVE_SQL})`).bind(fp, c.client).first<{ id: number }>();
  if (!row) throw new HttpError(409, "changed", "the blocker closed under you; raise it again");
  return { id: row.id, created: res[0]!.meta.changes === 1, blocker: await blocker(c, row.id) };
}

/** Move a blocker to another status; the audit row goes with it. An illegal move, or one that
    lost a race, is a 409. */
export async function move(c: Ctx, id: number, to: string, actor: Actor, detail: unknown = null): Promise<Blocker> {
  const b = await blocker(c, id);
  if (!STATUSES.has(to)) throw bad("status", `status must be one of ${[...STATUSES].join(", ")}`);
  if (!MOVES[b.status]!.has(to)) throw new HttpError(409, "illegal", `${b.status} -> ${to} is not allowed`);
  const final = to === "resolved" || to === "expired";
  const res = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE blockers SET status = ?, updated_at = ?, resolved_at = ? WHERE id = ? AND client = ? AND status = ?").bind(to, c.now, final ? c.now : null, id, c.client, b.status),
    event(c, id, actor, "status", b.status, to, detail),
  ]);
  if (res[0]!.meta.changes !== 1) throw new HttpError(409, "changed", "the blocker changed under you; read it again");
  return blocker(c, id);
}

/** Close a blocker below the account that has nothing left to wait for: no video at all is
    `expired`; videos, all of them supplied, is `resolved`. An account's blocker stays: the
    account still needs what it asks for, video or not. */
export async function settle(c: Ctx, id: number, actor: Actor = "system"): Promise<Blocker> {
  const b = await blocker(c, id);
  if (b.scope === "account" || !LIVE.includes(b.status) || b.videos.some((v) => v.resolved_at == null)) return b;
  const to = b.videos.length ? "resolved" : "expired";
  if (!MOVES[b.status]!.has(to)) return b; // a submission is being looked at: its own outcome closes it
  return move(c, id, to, actor, { why: b.videos.length ? "every video supplied" : "no video left" });
}

/** A video that was cancelled or expired leaves every live blocker; one left with nothing to
    wait for closes. The blockers it left. */
export async function detach(c: Ctx, slot: string, actor: Actor = "system", why: string | null = null): Promise<number[]> {
  if (!ID.test(slot)) throw bad("slot_id", "slot_id must be a slot id");
  const ids = (await c.env.DB.prepare(
    `SELECT v.blocker_id AS id FROM blocker_videos v JOIN blockers b ON b.id = v.blocker_id WHERE v.client = ?1 AND b.client = ?1 AND v.slot_id = ?2 AND b.status IN (${LIVE_SQL}) ORDER BY v.blocker_id`,
  ).bind(c.client, slot).all<{ id: number }>()).results.map((r) => r.id);
  for (const id of ids) {
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM blocker_videos WHERE blocker_id = ? AND client = ? AND slot_id = ?").bind(id, c.client, slot),
      event(c, id, actor, "video_detached", slot, null, why == null ? null : { why }),
      c.env.DB.prepare("UPDATE blockers SET updated_at = ? WHERE id = ? AND client = ?").bind(c.now, id, c.client),
    ]);
    await settle(c, id, actor);
  }
  return ids;
}
