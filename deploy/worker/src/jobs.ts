// A jobs row: local work for a PC that holds the client's files (docs/CLOUDFLARE-PLAN.md,
// "Jobs and routing"). The API (src/index.ts) and the dashboard pages insert through here.
// A job's payload carries the exact `python -m` argv spine/worker.py ARGV allows for its kind.
import { HOST_SERVES } from "./members.ts";

export const JOB_KINDS = new Set(["plan", "auto", "produce", "revise", "formats", "caption", "voice", "upload", "spec", "track", "learn", "pc"]); // pc: work a PC started on its own (a film rebuilt by hand), registered running so the page shows it // learn: the industry study of a new client (spine/learn.py). track: mix an Instagram song picked online (spine/worker.py)
export const ONCE_KINDS = new Set(["plan", "auto", "produce", "revise", "track", "learn", "cta"]); // the same command already waiting or running is the same job (a double click)
export const ONCE_MS = 7 * 24 * 60 * 60 * 1000;

export interface JobRow {
  id: number;
  kind: string;
  client: string;
  slot_id: string | null;
  state: string;
  holder: string | null;
  until: number | null;
  payload: string | null;
  result: string | null;
  by: number | null;
  created_at: number;
  updated_at: number;
}

// spine/week.py prepare's last lines when Claude's usage limit stopped the week (LIMIT_LINE, RESUME_LINE)
const LIMIT_RX = /Claude limit reached: ([^\n]+)/;
const RESUME_RX = /Resume at: (\S+)/;
export const PROBE_MS = 30 * 60 * 1000; // no reset time in Claude's words: try again then (week.py PROBE)

/** Claude's limit stopped this job (a week's plan, an edit, a video; spine/limit.py): Claude's words and when to go on (ms), else null. */
export function limitOf(j: JobRow | null | undefined): { said: string; until: number } | null {
  if (!j || j.state !== "failed") return null;
  let text = j.result ?? "";
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === "string") text = v;
  } catch { /* stored as plain text */ }
  const m = LIMIT_RX.exec(text);
  if (!m) return null;
  const at = Date.parse(RESUME_RX.exec(text)?.[1] ?? "");
  return { said: (m[1] ?? "").trim(), until: Number.isNaN(at) ? j.updated_at + PROBE_MS : at };
}

/** The client's Claude is out of usage until `until`: its newest job that hit the limit, of any kind, named a
    reset still to come. No Try again, Continue or Re-run is offered before then; they would only fail the same way. */
export async function pausedUntil(db: D1Database, client: string, now: number): Promise<{ said: string; until: number } | null> {
  const j = await db.prepare("SELECT * FROM jobs WHERE client = ? AND state = 'failed' AND result LIKE '%Claude limit reached:%' ORDER BY updated_at DESC, id DESC LIMIT 1").bind(client).first<JobRow>();
  const l = limitOf(j);
  return l && l.until > now ? l : null;
}

/** The cron's part: every week a limit stopped, whose reset has come and that nothing has picked up
    since, gets its plan job again (spine/week.py prepare continues where it stopped). */
export async function resumeWeeks(db: D1Database, now: number): Promise<string[]> {
  const rows = (await db.prepare(
    "SELECT * FROM jobs j WHERE j.kind = 'plan' AND j.state = 'failed' AND j.result LIKE '%Claude limit reached:%' AND j.updated_at > ?1"
    + " AND NOT EXISTS (SELECT 1 FROM jobs k WHERE k.client = j.client AND k.kind = 'plan' AND k.id > j.id)",
  ).bind(now - ONCE_MS).all<JobRow>()).results;
  const out: string[] = [];
  for (const j of rows) {
    const l = limitOf(j);
    const week = (JSON.parse(j.payload ?? "{}") as { argv?: string[] }).argv?.[3];
    if (!l || l.until > now || !week) continue;
    await insertJob(db, "plan", j.client, null, JSON.stringify({ argv: ["spine.week", "prepare", j.client, week] }), null, now);
    out.push(`${j.client} ${week}`);
  }
  return out;
}

/** The cron's part for everything else Claude's limit stops mid-creation (a video, an edit, formats,
    a caption, the industry study): once the reset has come, the same job is queued again, once.
    Not when its video is gone (deleted), nor when any newer job has been asked for that video since
    (a Re-run by hand, another edit), nor for a video-less job when a newer one of its kind exists. */
export async function resumeStopped(db: D1Database, now: number): Promise<string[]> {
  const rows = (await db.prepare(
    "SELECT * FROM jobs j WHERE j.kind NOT IN ('plan', 'pc') AND j.state = 'failed' AND j.result LIKE '%Claude limit reached:%' AND j.updated_at > ?1"
    + " AND (j.slot_id IS NULL OR EXISTS (SELECT 1 FROM posts p WHERE p.client = j.client AND p.slot_id = j.slot_id))"
    + " AND NOT EXISTS (SELECT 1 FROM jobs k WHERE k.client = j.client AND k.id > j.id AND (CASE WHEN j.slot_id IS NULL THEN k.kind = j.kind AND k.slot_id IS NULL ELSE k.slot_id = j.slot_id END))",
  ).bind(now - ONCE_MS).all<JobRow>()).results;
  const out: string[] = [];
  for (const j of rows) {
    const l = limitOf(j);
    if (!l || l.until > now) continue;
    await insertJob(db, j.kind, j.client, j.slot_id, j.payload, j.by, now);
    out.push(`${j.client} ${j.kind}${j.slot_id ? ` ${j.slot_id}` : ""}`);
  }
  return out;
}

export const HOST_SEEN_MS = 2 * 60 * 1000; // hosts.last_seen is written at most this often (a PC polls, and beats in a job, every minute)
export const HOST_GONE_MS = 5 * 60 * 1000; // a PC silent this long is not answering: the pages say so

/** Why nothing is being made for a client: the PC that holds its files went silent (`name`, `seen`),
    or no PC ever registered with them (`seen` null) while work waits. `waiting`: the jobs it left open. */
export interface PcDown {
  name: string | null;
  seen: number | null;
  waiting: number;
}

/** null while a PC with the client's files is answering, or none is needed yet. */
export async function pcDown(db: D1Database, client: string, now: number): Promise<PcDown | null> {
  // a PC that holds the folder but is not the client's to work on (an admin's, once the client has members) does not count
  const host = await db.prepare(`SELECT name, last_seen FROM hosts WHERE EXISTS (SELECT 1 FROM json_each(hosts.clients) WHERE value = ?) AND ${HOST_SERVES} ORDER BY last_seen DESC LIMIT 1`)
    .bind(client, client, client).first<{ name: string; last_seen: number }>();
  if (host && now - host.last_seen <= HOST_GONE_MS) return null;
  const open = await db.prepare("SELECT count(*) AS n FROM jobs WHERE client = ? AND kind NOT IN ('pc', 'learn') AND (state = 'queued' OR (state = 'running' AND until < ?))")
    .bind(client, now).first<{ n: number }>();
  const waiting = open?.n ?? 0;
  if (!host && !waiting) return null;
  return { name: host?.name ?? null, seen: host?.last_seen ?? null, waiting };
}

/** The row, or for a once-only kind the open job that already asks for the same thing. A done
    one does not count: the operator may plan the same week again on purpose. */
/** A job still at work: waiting, or running. A "pc" job's PC registered it itself and nobody else can
    run it: once that PC stops beating it is over, not stuck. */
export function working(j: JobRow | undefined, now = Date.now()): boolean {
  return j?.state === "queued" || (j?.state === "running" && (j.kind !== "pc" || (j.until ?? 0) > now));
}

export async function insertJob(
  db: D1Database, kind: string, client: string, slot: string | null, payload: string | null, by: number | null, now: number,
): Promise<{ id: number; same?: true }> {
  if (ONCE_KINDS.has(kind)) {
    // one statement: two requests at the same moment can't both find none and both insert
    const SAME = "SELECT id FROM jobs WHERE kind = ?1 AND client = ?2 AND payload IS ?4 AND state IN ('queued', 'running') AND created_at > ?7";
    const r = await db.prepare(`INSERT INTO jobs (kind, client, slot_id, payload, by, created_at, updated_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6 WHERE NOT EXISTS (${SAME})`)
      .bind(kind, client, slot, payload, by, now, now - ONCE_MS)
      .run();
    if (r.meta.changes) return { id: r.meta.last_row_id };
    const same = await db.prepare(`${SAME} ORDER BY id DESC LIMIT 1`).bind(kind, client, null, payload, null, null, now - ONCE_MS).first<{ id: number }>();
    if (same) return { id: same.id, same: true };
  }
  const r = await db.prepare("INSERT INTO jobs (kind, client, slot_id, payload, by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(kind, client, slot, payload, by, now, now)
    .run();
  return { id: r.meta.last_row_id };
}

/** The videos a week's plan job could not make (its result's `failed`, spine/worker.py), each as
    the failed produce job it would have been: the pages show it failed, and Re-run enqueues a
    produce that makes it from its brief. Only while nothing is made yet (BRIEFED, SCRIPTED); it
    carries the plan job's id, so any later job for the slot is newer. */
async function weekFailed(db: D1Database, client: string, slot?: string): Promise<JobRow[]> {
  const rows = (await db.prepare(
    "SELECT j.id, j.client, j.updated_at, json_extract(f.value, '$.slot') AS slot_id, json_extract(f.value, '$.error') AS error"
    + " FROM jobs j, json_each(CASE WHEN json_valid(j.result) THEN j.result END, '$.failed') f JOIN posts p ON p.client = j.client AND p.slot_id = json_extract(f.value, '$.slot')"
    + " WHERE j.client = ?1 AND j.kind = 'plan' AND j.state = 'done' AND p.state IN ('BRIEFED', 'SCRIPTED')"
    + " AND (?2 IS NULL OR p.slot_id = ?2)"
    // a newer plan of the same week is remaking it, or made it (its own `failed` counts); one that failed did neither
    + " AND NOT EXISTS (SELECT 1 FROM jobs k WHERE k.client = j.client AND k.kind = 'plan' AND k.id > j.id AND k.state <> 'failed'"
    + " AND json_extract(k.payload, '$.argv[3]') IS json_extract(j.payload, '$.argv[3]'))",
  ).bind(client, slot ?? null).all<{ id: number; client: string; updated_at: number; slot_id: string; error: string | null }>()).results;
  return rows.map((r) => ({
    id: r.id, kind: "produce", client: r.client, slot_id: r.slot_id, state: "failed", holder: null, until: null,
    payload: JSON.stringify({ argv: ["spine.manual", "produce", r.client, r.slot_id], from_brief: true }), result: JSON.stringify(r.error ?? ""),
    by: null, created_at: r.updated_at, updated_at: r.updated_at,
  }));
}

/** A week's failed video unless the slot has a newer produce job. */
function addFailed(per: Record<string, JobRow>, j: JobRow): void {
  if (!per.produce || per.produce.id < j.id) per.produce = j;
}

/** The newest job per kind for one slot. */
export async function slotJobs(db: D1Database, client: string, slot: string): Promise<Record<string, JobRow>> {
  const rows = (await db.prepare("SELECT * FROM jobs WHERE client = ?1 AND slot_id = ?2 AND id IN (SELECT max(id) FROM jobs WHERE client = ?1 AND slot_id = ?2 GROUP BY kind)").bind(client, slot).all<JobRow>()).results;
  const out: Record<string, JobRow> = Object.fromEntries(rows.map((j) => [j.kind, j]));
  for (const j of await weekFailed(db, client, slot)) addFailed(out, j);
  return out;
}

/** The newest job per (slot, kind) for a client: {slot: {kind: job}}; the client-wide jobs under "". */
export async function latestJobs(db: D1Database, client: string): Promise<Map<string, Record<string, JobRow>>> {
  const rows = (await db.prepare("SELECT * FROM jobs WHERE client = ?1 AND id IN (SELECT max(id) FROM jobs WHERE client = ?1 GROUP BY slot_id, kind)").bind(client).all<JobRow>()).results;
  const out = new Map<string, Record<string, JobRow>>();
  for (const j of rows) {
    const key = j.slot_id ?? "";
    const per = out.get(key) ?? {};
    per[j.kind] = j;
    out.set(key, per);
  }
  for (const j of await weekFailed(db, client)) {
    const per = out.get(j.slot_id!) ?? {};
    addFailed(per, j);
    out.set(j.slot_id!, per);
  }
  return out;
}
