// Submit means retry: when what a member sent answers the last task holding a video, the video is
// queued to be made at once, with no one asking. A PC makes it with `spine.manual produce`, which
// validates the plan again first (spine/validate.py): anything still missing is a task again and
// the video waits. A submission is taken once (its key), and a video is queued once (a produce job
// already waiting or running for it is the same job), so a double click, a refresh or a retry never
// makes it twice. The member is told what was taken, what is being made and what still waits.

import { blockersOf } from "./blockers.ts";
import type { Ctx } from "./db.ts";
import { insertJob } from "./jobs.ts";

const KEY = /^[\w-]{8,64}$/;
const NOT_MADE = new Set(["IDEA", "BRIEFED", "SCRIPTED"]); // a video that has not been made yet (spine/state.py)

/** True the first time this submission's key is seen for the client; false for a repeat. A
    missing or malformed key is never a repeat (an old page): the per-video guards still hold. */
export async function firstTime(c: Ctx, key: unknown): Promise<boolean> {
  if (typeof key !== "string" || !KEY.test(key)) return true;
  const r = await c.env.DB.prepare("INSERT OR IGNORE INTO submissions (client, key, at, by) VALUES (?, ?, ?, ?)").bind(c.client, key, c.now, c.by).run();
  return r.meta.changes === 1;
}

export interface Requeued {
  making: string[]; // queued to be made now
  waiting: Record<string, string[]>; // still held: the titles of the tasks that hold each
}

/** Queue every video in `slots` that nothing of the member's holds any more and that is not made yet. */
export async function requeue(c: Ctx, slots: string[]): Promise<Requeued> {
  const out: Requeued = { making: [], waiting: {} };
  for (const slot of [...new Set(slots)]) {
    const holds = (await blockersOf(c, slot)).filter((b) => b.assignee === "member");
    if (holds.length) {
      out.waiting[slot] = holds.map((b) => b.title);
      continue;
    }
    const row = await c.env.DB.prepare("SELECT state FROM posts WHERE client = ? AND slot_id = ?").bind(c.client, slot).first<{ state: string }>();
    if (!row || !NOT_MADE.has(row.state)) continue;   // made, gone or out: nothing to make
    await insertJob(c.env.DB, "produce", c.client, slot, JSON.stringify({ argv: ["spine.manual", "produce", c.client, slot], from_brief: true }), c.by, c.now);
    out.making.push(slot);
  }
  return out;
}

/** The query a page reads to say what happened (gotNote): taken, being made, still waiting. */
export function gotQuery(taken: number, r: Requeued): string {
  const waits = [...new Set(Object.values(r.waiting).flat())];
  return new URLSearchParams({ got: String(taken), making: String(r.making.length), waits: String(Object.keys(r.waiting).length), ...(waits.length ? { for: waits.slice(0, 3).join(" | ") } : {}) }).toString();
}
