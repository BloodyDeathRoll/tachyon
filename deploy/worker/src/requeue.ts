// Submit means retry: when what a member sent answers the last task holding a video, the video is
// queued to be made at once, with no one asking. A PC makes it with `spine.manual produce`, which
// validates the plan again first (spine/validate.py): anything still missing is a task again and
// the video waits. A submission is taken once (its key), and a video is queued once (a produce job
// already waiting or running for it is the same job), so a double click, a refresh or a retry never
// makes it twice. The member is told what was taken, what is being made and what still waits.

import { blockersOf, LIVE_SQL } from "./blockers.ts";
import type { Ctx } from "./db.ts";
import { insertJob } from "./jobs.ts";
import { system } from "./threads.ts";

const KEY = /^[\w-]{8,64}$/;
const MISSED_MS = 24 * 60 * 60 * 1000;   // how far back a retry makes what a stopped submission left
const NOT_MADE = new Set(["IDEA", "BRIEFED", "SCRIPTED"]); // a video that has not been made yet (spine/state.py)

/** True the first time this submission's key is seen for the client; false for a repeat. A
    missing or malformed key is never a repeat (an old page): the per-video guards still hold. */
export async function firstTime(c: Ctx, key: unknown): Promise<boolean> {
  if (typeof key !== "string" || !KEY.test(key)) return true;
  const r = await c.env.DB.prepare("INSERT OR IGNORE INTO submissions (client, key, at, by) VALUES (?, ?, ?, ?)").bind(c.client, key, c.now, c.by).run();
  return r.meta.changes === 1;
}

/** `work`, run only the first time this submission's key is seen (null for a repeat). Work that
    fails gives its key back: the retry the member makes after an error is not a repeat. */
export async function once<T>(c: Ctx, key: unknown, work: () => Promise<T>): Promise<T | null> {
  if (!(await firstTime(c, key))) return null;
  try {
    return await work();
  } catch (e) {
    try {
      if (typeof key === "string") await c.env.DB.prepare("DELETE FROM submissions WHERE client = ? AND key = ?").bind(c.client, key).run();
    } catch {
      // the work's error is the one to see
    }
    throw e;
  }
}

/** A submission: what the member sent (`work`, once per key, giving the videos it freed), then
    those videos made, and with them any video freed before that nothing holds and nothing was ever
    queued for since (a submission that stopped after it was taken): a retry makes what it missed. */
export async function answer<T>(c: Ctx, key: unknown, work: () => Promise<{ value: T; freed: string[] }>): Promise<{ value: T; freed: string[]; made: Requeued } | null> {
  const done = await once(c, key, work);
  const made = await requeue(c, done?.freed ?? []);
  made.making.push(...(await missed(c)));
  return done && { ...done, made };
}

/** Make the videos a submission that stopped after it was taken left unmade (see answer); a retry
    lands here however it is turned away. Returns those now being made. */
export async function missed(c: Ctx): Promise<string[]> {
  return (await requeue(c, await unqueued(c))).making;
}

/** The client's videos a task held and nothing holds now, not made, with no job to make them since. */
async function unqueued(c: Ctx): Promise<string[]> {
  const rows = (await c.env.DB.prepare(
    "SELECT DISTINCT v.slot_id FROM blocker_videos v JOIN posts p ON p.client = v.client AND p.slot_id = v.slot_id"
    + " WHERE v.client = ?1 AND v.resolved_at > ?2 AND p.state IN ('IDEA', 'BRIEFED', 'SCRIPTED')"   // freed lately: a retry comes within minutes, never an old video
    + ` AND NOT EXISTS (SELECT 1 FROM blocker_videos h JOIN blockers b ON b.id = h.blocker_id WHERE h.client = ?1 AND b.client = ?1 AND h.slot_id = v.slot_id AND h.resolved_at IS NULL AND b.status IN (${LIVE_SQL}))`
    + " AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.client = ?1 AND j.slot_id = v.slot_id AND j.kind = 'produce' AND j.created_at >= v.resolved_at)",
  ).bind(c.client, c.now - MISSED_MS).all<{ slot_id: string }>()).results;
  return rows.map((r) => r.slot_id);
}

export interface Requeued {
  making: string[]; // queued to be made now
  waiting: Record<string, string[]>; // still held: the titles of the tasks that hold each
}

/** Queue every video in `slots` that no task holds any more (the member's or a fix of ours) and that is not made yet. */
export async function requeue(c: Ctx, slots: string[]): Promise<Requeued> {
  const out: Requeued = { making: [], waiting: {} };
  for (const slot of [...new Set(slots)]) {
    const holds = await blockersOf(c, slot);
    if (holds.length) {
      out.waiting[slot] = [...new Set(holds.map((b) => (b.assignee === "member" ? b.title : "a fix of ours")))];
      continue;
    }
    const row = await c.env.DB.prepare("SELECT state FROM posts WHERE client = ? AND slot_id = ?").bind(c.client, slot).first<{ state: string }>();
    if (!row || !NOT_MADE.has(row.state)) continue;   // made, gone or out: nothing to make
    await insertJob(c.env.DB, "produce", c.client, slot, JSON.stringify({ argv: ["spine.manual", "produce", c.client, slot], from_brief: true }), c.by, c.now);
    out.making.push(slot);
    await system(c, `video:${slot}`, "Being made now. It comes to Needs approval when it is ready.");
  }
  return out;
}

/** The query a page reads to say what happened (gotNote): taken, being made, still waiting. */
export function gotQuery(taken: number, r: Requeued): string {
  const waits = [...new Set(Object.values(r.waiting).flat())];
  return new URLSearchParams({ got: String(taken), making: String(r.making.length), waits: String(Object.keys(r.waiting).length), ...(waits.length ? { for: waits.slice(0, 3).join(" | ") } : {}) }).toString();
}
