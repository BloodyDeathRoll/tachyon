// "Needs you": the member's open tasks (src/blockers.ts) at the top of the Overview, one card per
// task with the videos it holds, and each task's own page, /<client>/needs/<id>. Only tasks the
// member can act on are listed (assignee "member"); a fix of ours is not theirs to do. The counts
// are read from the blockers on every render, so resolving a video anywhere moves them at once.
// Text from the plan (titles, hooks, the words a video must say) may be Hebrew: it is set with
// dir=auto, so a right-to-left line reads right to left in a left-to-right page.

import { blocker as blockerOf, blockers, type Blocker } from "../blockers.ts";
import type { PostRow } from "../db.ts";
import { HttpError } from "../http.ts";
import { esc, icon, path, shell, slotNo, titleOf, when, type Json, type Page } from "./shell.ts";

/** The button on a task's card: what the member does. */
const ACTION: Record<string, string> = {
  missing_closing_card: "Define closing card",
  missing_spoken_lines: "Write the lines",
  missing_brand_asset: "Upload your logo",
  missing_link_or_destination: "Set where it leads",
  approval_needed: "Review",
};
const HISTORY = 10; // done tasks shown under the open ones

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const open = (b: Blocker) => b.videos.filter((v) => v.resolved_at == null);

/** The member's live tasks and the videos they hold now. */
export async function memberTasks(p: Page): Promise<{ tasks: Blocker[]; videos: Set<string> }> {
  const tasks = (await blockers(p.c)).filter((b) => b.assignee === "member");
  return { tasks, videos: new Set(tasks.flatMap((b) => open(b).map((v) => v.slot_id))) };
}

/** "3 videos need you — 2 things to fix" (no video: just the things). */
export function headline(videos: number, tasks: number): string {
  const things = plural(tasks, "thing to fix", "things to fix");
  return videos ? `${plural(videos, "video needs you", "videos need you")} — ${things}` : `${things}`;
}

function thumb(p: Page, slot: string, row: PostRow | undefined, meta: Json): string {
  const [wk, no] = slotNo(slot);
  const href = path(p.client.id, slot);
  const img = row?.cover_key ? `<img src='/m/${encodeURIComponent(p.client.id)}/${encodeURIComponent(slot)}/cover' alt='' loading=lazy>` : `<span class=ph>${esc(wk)}${wk ? " · " : ""}${esc(no)}</span>`;
  return `<li><a href='${href}'>${img}<b dir=auto>${esc(row ? titleOf(row, meta) : slot)}</b><small>${row?.scheduled_at ? when(row.scheduled_at) : "No time yet"}</small></a></li>`;
}

/** The Overview's section: nothing at all while the member has nothing to do. */
export async function needsSection(p: Page, all: PostRow[], meta: Map<string, Json>): Promise<string> {
  const { tasks, videos } = await memberTasks(p);
  if (!tasks.length) return "";
  const done = (await blockers(p.c, "all")).filter((b) => b.assignee === "member" && (b.status === "resolved" || b.status === "expired"))
    .sort((a, b) => (b.resolved_at ?? b.updated_at) - (a.resolved_at ?? a.updated_at));   // the latest done first
  const rows = new Map(all.map((r) => [r.slot_id, r]));
  const base = path(p.client.id);
  const cards = tasks.map((b) => {
    const vids = open(b);
    const list = vids.length ? `<ul class=nvids>${vids.map((v) => thumb(p, v.slot_id, rows.get(v.slot_id), meta.get(v.slot_id) ?? {})).join("")}</ul>` : "";
    const holds = vids.length ? plural(vids.length, "video waits", "videos wait") : "Every new video waits for this";
    return `<li class=ntask><div class=row><div><h3 dir=auto>${esc(b.title)}</h3><p class=hint>${holds}</p></div>`
      + `<a class='btn pri' href='${base}/needs/${b.id}'>${esc(ACTION[b.type] ?? "Open")}</a></div>`
      + (b.explanation ? `<p dir=auto>${esc(b.explanation)}</p>` : "") + list + "</li>";
  }).join("");
  const past = done.slice(0, HISTORY).map((b) => `<li><a href='${base}/needs/${b.id}' dir=auto>${esc(b.title)}</a> <span class=muted>${b.status === "resolved" ? "Done" : "No longer needed"}</span></li>`).join("");
  const history = past ? `<details class=nhist><summary>Done</summary><ul>${past}</ul></details>` : "";
  return `<section class='card needs' id=needs><h2>${icon("alert", 20)}Needs you</h2><p class=nhead>${esc(headline(videos.size, tasks.length))}</p><ul class=ntasks>${cards}</ul>${history}</section>`;
}

/** GET /<client>/needs/<id>: one task, what it asks for and the videos it holds. Another
    client's task, or none: 404. */
export async function renderTask(p: Page, id: string, all: PostRow[], meta: Map<string, Json>): Promise<Response> {
  if (!/^\d{1,12}$/.test(id)) throw new HttpError(404, "blocker", "no such task");
  const b = await blockerOf(p.c, Number(id));
  if (b.assignee !== "member") throw new HttpError(404, "blocker", "no such task");
  const rows = new Map(all.map((r) => [r.slot_id, r]));
  const live = ["open", "submitted", "validating", "escalated"].includes(b.status);
  const vids = b.videos.map((v) => {
    const row = rows.get(v.slot_id);
    const m = meta.get(v.slot_id) ?? {};
    const need = v.need as { hook?: unknown; must_say?: unknown; words?: unknown };
    const facts = [
      typeof need.hook === "string" && need.hook ? `<p><small>On screen</small><span dir=auto>${esc(need.hook)}</span></p>` : "",
      v.segment ? `<p><small>When you speak</small><span>${v.segment.start_sec}–${v.segment.end_sec} s</span></p>` : "",
      Array.isArray(need.words) && need.words.length === 2 ? `<p><small>Length</small><span>${esc(need.words[0])}–${esc(need.words[1])} words</span></p>` : "",
      Array.isArray(need.must_say) && need.must_say.length ? `<p><small>Must include</small><span dir=auto>${need.must_say.map((w) => `<mark>${esc(w)}</mark>`).join(" ")}</span></p>` : "",
    ].join("");
    const state = v.resolved_at != null ? `<span class=muted>Done</span>` : "";
    return `<li class=nvideo><div class=row><a href='${path(p.client.id, v.slot_id)}'><b dir=auto>${esc(row ? titleOf(row, m) : v.slot_id)}</b></a>${state}</div>`
      + `<p class=hint>${row?.scheduled_at ? when(row.scheduled_at) : "No time yet"}</p>${facts ? `<div class=nfacts>${facts}</div>` : ""}</li>`;
  }).join("");
  const status = live ? "" : `<div class=note>${b.status === "resolved" ? "Done: nothing more is needed here." : b.status === "expired" ? "No longer needed: the videos it held were cancelled." : "Closed."}</div>`;
  const body = `<a class=back href='${path(p.client.id)}#needs'>${icon("back", 16)}Overview</a><div class=needpage>`
    + `<section class='card needs'><h1 dir=auto>${esc(b.title)}</h1>${b.explanation ? `<p dir=auto>${esc(b.explanation)}</p>` : ""}${status}`
    + (vids ? `<h2>${plural(b.videos.length, "video", "videos")}</h2><ul class=nvlist>${vids}</ul>` : "")
    + "</section></div>";
  return shell(p, "overview", body, b.title);
}
