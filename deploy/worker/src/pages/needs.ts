// "Needs you": the member's open tasks (src/blockers.ts) at the top of the Overview, one card per
// task with the videos it holds, and each task's own page, /<client>/needs/<id>. Only tasks the
// member can act on are listed (assignee "member"); a fix of ours is not theirs to do. The counts
// are read from the blockers on every render, so resolving a video anywhere moves them at once.
// Text from the plan (titles, hooks, the words a video must say) may be Hebrew: it is set with
// dir=auto, so a right-to-left line reads right to left in a left-to-right page.

import { blocker as blockerOf, blockers, blockersOf, move, type Blocker, type BlockerVideo } from "../blockers.ts";
import { files, type PostRow } from "../db.ts";
import { CARD_TASKS, cardOf, parseCard, saveCard } from "../card.ts";
import { cardForm } from "./brand.ts";
import { answer, gotQuery, missed } from "../requeue.ts";
import { threadCard } from "./thread.ts";
import { cardFields, close, pending } from "../understand.ts";
import { system } from "../threads.ts";
import { asked, drafts, gemini, MAX_CHARS, rulesOf, saveDraft, submit, suggest, WORDS_PER_SEC, type Draft, type Outcome, type Problem } from "../lines.ts";
import type { Fetcher } from "../graph.ts";
import { HttpError } from "../http.ts";
import { esc, icon, path, redirect, shell, slotNo, titleOf, when, type Json, type Page } from "./shell.ts";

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

/** What a video of a task asks for: the line on screen, when they speak, how long, which words. */
function facts(v: BlockerVideo): string {
  const need = v.need as { hook?: unknown; must_say?: unknown; words?: unknown };
  const out = [
    typeof need.hook === "string" && need.hook ? `<p><small>On screen</small><span dir=auto>${esc(need.hook)}</span></p>` : "",
    v.segment ? `<p><small>When you speak</small><span>${v.segment.start_sec}–${v.segment.end_sec} s</span></p>` : "",
    Array.isArray(need.words) && need.words.length === 2 ? `<p><small>Length</small><span>${esc(need.words[0])}–${esc(need.words[1])} words</span></p>` : "",
    Array.isArray(need.must_say) && need.must_say.length ? `<p><small>Must include</small><span dir=auto>${need.must_say.map((w) => `<mark>${esc(w)}</mark>`).join(" ")}</span></p>` : "",
  ].join("");
  return out ? `<div class=nfacts>${out}</div>` : "";
}

/** One video's box for its lines: the caption, what is asked before they write, the box with its
    count, seconds and required words, what to change when a try did not fit, and a suggestion.
    `one`: a button to submit this video alone. */
async function lineBox(p: Page, v: BlockerVideo, bad: Problem[], text: string, one: boolean, ours = false): Promise<string> {
  const r = rulesOf(v);
  const caption = (await files(p.c, v.slot_id))["caption.txt"]?.trim();
  const he = r.lang === "he" ? " dir=rtl lang=he" : " dir=auto";   // the member's language: Hebrew is set right to left outright
  const ticks = r.must.map((w) => `<li data-w='${esc(w)}'>${icon("check", 13)}<span dir=auto>${esc(w)}</span></li>`).join("");
  return (caption ? `<details class=ncap><summary>Caption</summary><p dir=auto>${esc(caption)}</p></details>` : "")
    + `<div class=nbox data-slot='${esc(v.slot_id)}' data-min='${r.min ?? ""}' data-max='${r.max ?? ""}'>`
    + `<p class=nreq${he}>${esc(asked(r))}</p>`
    + (ours ? `<p class=ndraft>Draft by Tachyon. Edit it, or submit it as it is. Nothing is used until you submit.</p>` : "")
    + `<textarea name='l:${esc(v.slot_id)}'${he} rows=4 maxlength=${MAX_CHARS} aria-label='Your lines'${bad.length ? " aria-invalid=true" : ""}>${esc(text)}</textarea>`
    + `<div class=nmeter><span class=wc></span><span class=dur></span>${ticks ? `<ul class=nticks>${ticks}</ul>` : ""}</div>`
    + (bad.length ? `<ul class=nerr role=alert${he}>${bad.map((x) => `<li>${esc(x.message)}</li>`).join("")}</ul>`
      + `<p class=hint>Write it again, or ask for a version that already fits. Nothing is used until you submit it.</p>` : "")
    + `<div class=nact>${one ? `<button class='btn sec' name=only value='${esc(v.slot_id)}'>Submit this one</button>` : ""}`
    + `<button type=button class='btn sec' data-suggest>${icon("redo", 15)}Suggest a version</button></div>`
    + `<div class=nsug hidden><p class=nsugh>Suggested by Tachyon</p><p class=nsugt${he}></p><button type=button class='btn sec' data-use>Use this</button></div>`
    + "</div>";
}

/** The video page's own "Needs you": the tasks that hold this video, the same records as the
    Overview's. Its lines are written right here; anything else opens its task. A fix of ours says
    so and asks for nothing. Empty when nothing holds the video. */
export async function videoNeeds(p: Page, slot: string): Promise<string> {
  const mine = (await blockersOf(p.c, slot));
  if (!mine.length) return "";
  const base = path(p.client.id);
  const kept = new Map<number, Map<string, Draft>>();
  const parts = await Promise.all(mine.map(async (b) => {
    const v = b.videos.find((x) => x.slot_id === slot)!;
    if (b.assignee !== "member") return `<li class=ntask><h3 dir=auto>${esc(b.title)}</h3><p>We are fixing this. Nothing is needed from you.</p></li>`;
    if (b.type === "missing_spoken_lines") {
      if (!kept.has(b.id)) kept.set(b.id, await drafts(p.c, b.id));
      const d = kept.get(b.id)!.get(slot);
      return `<li class=ntask><h3 dir=auto>${esc(b.title)}</h3>${facts(v)}<form method=post action='${base}/needs/${b.id}' class=nform>`
        + `${keyField()}<input type=hidden name=only value='${esc(slot)}'><input type=hidden name=back value=video>${await lineBox(p, v, [], d?.text ?? "", false, d?.ours)}`
        + `<div class=nsubmit><button class='btn pri'>Submit</button></div></form></li>`;
    }
    return `<li class=ntask><div class=row><h3 dir=auto>${esc(b.title)}</h3><a class='btn pri' href='${base}/needs/${b.id}'>${esc(ACTION[b.type] ?? "Open")}</a></div>${b.explanation ? `<p dir=auto>${esc(b.explanation)}</p>` : ""}</li>`;
  }));
  const asks = mine.some((b) => b.assignee === "member");
  return `<section class='card needs' id=needs><h2>${icon("alert", 20)}${asks ? "Waiting on you" : "We are fixing something"}</h2><ul class=ntasks>${parts.join("")}</ul>`
    + (mine.some((b) => b.type === "missing_spoken_lines" && b.assignee === "member") ? `<script>${LINES_JS}</script>` : "") + "</section>";
}

/** GET /<client>/needs/<id>: one task, what it asks for and the videos it holds; a spoken-lines
    task is answered here, a box per video. Another client's task, one of ours, or none: 404.
    `sent`: a submission that was not all taken, shown again with what to change. */
export async function renderTask(p: Page, id: string, all: PostRow[], meta: Map<string, Json>, sent?: Outcome, got = ""): Promise<Response> {
  const b = sent?.blocker ?? (await memberTask(p, id));
  const rows = new Map(all.map((r) => [r.slot_id, r]));
  const live = ["open", "submitted", "validating", "escalated"].includes(b.status);
  const form = live && b.type === "missing_spoken_lines";
  const card = live && CARD_TASKS.has(b.type);   // answered by the account's card: its form, right here
  const kept = form ? await drafts(p.c, b.id) : new Map<string, Draft>();
  const open = b.videos.filter((v) => v.resolved_at == null).length;
  const vids = (await Promise.all(b.videos.map(async (v) => {
    const row = rows.get(v.slot_id);
    const done = v.resolved_at != null;
    const given = done && typeof (v.value as { text?: unknown } | null)?.text === "string" ? `<p class=ngiven dir=auto>${esc((v.value as { text: string }).text)}</p>` : "";
    const head = `<li class=nvideo id='v-${esc(v.slot_id)}'><div class=row><a href='${path(p.client.id, v.slot_id)}'><b dir=auto>${esc(row ? titleOf(row, meta.get(v.slot_id) ?? {}) : v.slot_id)}</b></a>${done ? `<span class=ndone>${icon("check", 15)}Done</span>` : ""}</div>`
      + `<p class=hint>${row?.scheduled_at ? when(row.scheduled_at) : "No time yet"}</p>${facts(v)}`;
    if (!form || done) return `${head}${given}</li>`;
    const d = kept.get(v.slot_id);
    return `${head}${await lineBox(p, v, sent?.problems[v.slot_id] ?? [], sent?.texts[v.slot_id] ?? d?.text ?? "", open > 1, !sent && d?.ours)}</li>`;
  }))).join("");
  const status = live ? "" : `<div class=note>${b.status === "resolved" ? "Done: nothing more is needed here." : b.status === "expired" ? "No longer needed: the videos it held were cancelled." : "Closed."}</div>`;
  const list = vids ? `<h2>${plural(b.videos.length, "video", "videos")}</h2><ul class=nvlist>${vids}</ul>` : "";
  const inner = card
    ? `<h2>Your closing card</h2>${cardForm(p, cardOf(p.client.grants), {}, { action: `${path(p.client.id)}/settings/brand`, back: "needs", submit: "Save the card" })}${list}`
    : form && open
    ? `<form method=post action='${path(p.client.id)}/needs/${b.id}' class=nform>${keyField()}${list}<div class=nsubmit><button class='btn pri'>${open > 1 ? "Submit all" : "Submit"}</button></div></form><script>${LINES_JS}</script>`
    : list;
  const body = `<a class=back href='${path(p.client.id)}#needs'>${icon("back", 16)}Overview</a><div class=needpage>`
    + gotNote(new URLSearchParams(got)) + `<section class='card needs'><h1 dir=auto>${esc(b.title)}</h1>${b.explanation ? `<p dir=auto>${esc(b.explanation)}</p>` : ""}${status}${inner}</section>`
    + await threadCard(p, `task:${b.id}`, `${path(p.client.id)}/needs/${b.id}`, "A question about this? Write it here: the Tachyon team reads it.")
    + (live && b.status !== "escalated" && b.assignee === "member" ? `<form method=post action='${path(p.client.id)}/needs/${b.id}/help' class=nhelp><button class='btn sec'>I need help</button><small class=hint>The Tachyon team sees this task and answers in the conversation.</small></form>` : "")
    + (b.status === "escalated" ? "<p class=hint>The Tachyon team is looking at this with you.</p>" : "") + "</div>";
  const res = shell(p, "overview", body, b.title);
  return sent ? new Response(res.body, { status: 422, headers: res.headers }) : res;
}

/** Who is acting on this account: its member, or the operator (an admin who is no member of it).
    An admin answering for their own account acts as its member. */
export async function actorOf(p: Page): Promise<"member" | "operator"> {
  if (!p.user.admin) return "member";
  const own = await p.env.DB.prepare("SELECT 1 FROM memberships WHERE user = ? AND client = ?").bind(p.user.id, p.client.id).first();
  return own ? "member" : "operator";
}

/** The submission's key: a page sends each submission once (src/requeue.ts firstTime). */
export function keyField(): string {
  return `<input type=hidden name=key value='${crypto.randomUUID()}'>`;
}

/** What the last submission did, from the address it landed on: taken, being made, still waiting. */
export function gotNote(q: URLSearchParams): string {
  const got = Number(q.get("got"));
  if (!Number.isInteger(got) || got <= 0) return "";
  const making = Number(q.get("making")) || 0;
  const waits = Number(q.get("waits")) || 0;
  const what = (q.get("for") ?? "").split(" | ").filter(Boolean).slice(0, 3);
  const parts = [making ? `${plural(making, "video is", "videos are")} being made now: each comes to Needs approval when it is ready.` : "",
    waits ? `${plural(waits, "video still waits", "videos still wait")}${what.length ? ` for: ${what.map((w) => esc(w)).join(", ")}` : ""}.` : ""].filter(Boolean).join(" ");
  return `<div class='banner ok' role=status><span><b>Got it</b>${plural(got, "video", "videos")} answered. ${parts}</span></div>`;
}

/** The member's task by the id in the address: another client's, one of ours, or none is a 404. */
async function memberTask(p: Page, id: string): Promise<Blocker> {
  if (!/^\d{1,12}$/.test(id)) throw new HttpError(404, "blocker", "no such task");
  const b = await blockerOf(p.c, Number(id));
  if (b.assignee !== "member" && !p.user.admin) throw new HttpError(404, "blocker", "no such task");   // ours: the operator's to see
  return b;
}

/** POST /<client>/needs/<id>/help: the member asks the Tachyon team; the task goes to the operator's queue. */
export async function helpTask(p: Page, id: string): Promise<Response> {
  const b = await memberTask(p, id);
  if (b.status === "open") {   // only an open task: one already with the team, done or being checked says so on its page
    await move(p.c, b.id, "escalated", "member", { why: "the member asked for help" });
    await system(p.c, `task:${b.id}`, "You asked for help. The Tachyon team answers here.");
  }
  return redirect(`${path(p.client.id)}/needs/${b.id}#thread`);
}

/** POST /<client>/needs/<id>: the lines of every open video (Submit all) or of one (`only`).
    All taken: back to the Overview with a note; else the page again with what to change. */
export async function submitTask(p: Page, id: string, form: FormData, all: PostRow[], meta: Map<string, Json>): Promise<Response> {
  const b = await memberTask(p, id);
  if (!["open", "escalated"].includes(b.status)) {   // a retry after it was done: its page says so, and what it missed is made
    await missed(p.c);
    return redirect(`${path(p.client.id)}/needs/${b.id}`);
  }
  const only = form.get("only");
  const given: Record<string, string> = {};
  for (const v of b.videos) {
    if (v.resolved_at != null || (typeof only === "string" && only && only !== v.slot_id)) continue;
    const t = form.get(`l:${v.slot_id}`);
    if (typeof t === "string") given[v.slot_id] = t;
  }
  const fromVideo = form.get("back") === "video" && typeof only === "string";
  const done = await answer(p.c, form.get("key"), async () => {
    const out = await submit(p.c, b.id, given, await actorOf(p));
    return { value: out, freed: out.taken };   // a video nothing holds any more is made now
  });
  if (!done) return redirect(fromVideo ? path(p.client.id, only as string) : `${path(p.client.id)}/needs/${b.id}`);   // the same submission again: it was taken
  const { value: out, made } = done;
  if (Object.keys(out.problems).length) return renderTask(p, id, all, meta, out, gotQuery(out.taken.length, made));
  const q = out.taken.length ? `?${gotQuery(out.taken.length, made)}` : "";
  if (fromVideo && out.taken.includes(only as string)) return redirect(`${path(p.client.id, only as string)}${q}`);   // from the video page: back to it
  const left = out.blocker.videos.some((v) => v.resolved_at == null);
  return redirect(left ? `${path(p.client.id)}/needs/${b.id}${q}` : `${path(p.client.id)}${q}#needs`);
}

/** The conversation a member's message was written in: Tachyon answers there. */
async function whereSaid(p: Page, message: number, task: number): Promise<string> {
  const m = await p.env.DB.prepare("SELECT target FROM messages WHERE id = ? AND client = ?").bind(message, p.c.client).first<{ target: string }>();
  return m?.target ?? `task:${task}`;
}

/** POST /<client>/needs/<id>/apply {proposal, do, key, back}: what Tachyon understood from the
    member's message, used (do=use: the form's own submit, through the same checks) or set aside. */
export async function applyTask(p: Page, id: string, form: FormData, all: PostRow[], meta: Map<string, Json>): Promise<Response> {
  const b = await memberTask(p, id);
  const x = await pending(p.c, form.get("proposal"));
  if (x.blocker_id !== b.id) throw new HttpError(404, "proposal", "no such proposal");
  const home = path(p.client.id);
  const want = String(form.get("back") ?? "");
  const back = `${want === home || want.startsWith(`${home}/`) ? want : `${home}/needs/${b.id}`}#thread`;   // only back into this client's pages
  if (form.get("do") === "dismiss") {
    if (await close(p.c, x.id, "dismissed")) await system(p.c, await whereSaid(p, x.message_id, b.id), "Set aside. Write it again here, or use the boxes above.");
    return redirect(back);
  }
  if (x.status !== "pending") return redirect(back);   // used already: a double click
  if (!["open", "escalated"].includes(b.status)) {
    await missed(p.c);
    return redirect(`${home}/needs/${b.id}`);
  }
  if (x.card) {   // the account's card: the card form's own save, through the same checks
    const now = await p.env.DB.prepare("SELECT grants FROM clients WHERE id = ?").bind(p.c.client).first<{ grants: string | null }>();
    const grants = JSON.parse(now?.grants || "{}") as Json;   // the card as it is now: what they gave goes over it, the rest is kept
    const f = new FormData();
    for (const [k, v] of Object.entries(cardFields(x.card.given, grants))) f.set(k, v);
    const { card, errors } = parseCard(f, cardOf(grants));
    if (Object.keys(errors).length) {
      if (await close(p.c, x.id, "dismissed")) await system(p.c, await whereSaid(p, x.message_id, b.id), `This no longer fits: ${Object.values(errors).join(" ")}`);
      return redirect(back);
    }
    const done = await answer(p.c, form.get("key"), async () => {
      const freed = await saveCard({ ...p.c, env: p.env }, card, null);
      await close(p.c, x.id, "applied");
      return { value: null, freed };
    });
    if (!done) return redirect(back);
    return redirect(`${back.replace(/#thread$/, "")}${back.includes("?") ? "&" : "?"}${gotQuery(done.freed.length, done.made)}#thread`);
  }
  const given = Object.fromEntries(x.values.map((v) => [v.slot_id, v.text]));
  const done = await answer(p.c, form.get("key"), async () => {
    const out = await submit(p.c, b.id, given, await actorOf(p));
    if (!Object.keys(out.problems).length && out.taken.length) await close(p.c, x.id, "applied");
    else if (!Object.keys(out.problems).length && (await close(p.c, x.id, "dismissed"))) await system(p.c, await whereSaid(p, x.message_id, b.id), "Those videos have their lines already: nothing was changed.");
    return { value: out, freed: out.taken };
  });
  if (!done) return redirect(back);
  const { value: out, made } = done;
  if (Object.keys(out.problems).length) return renderTask(p, id, all, meta, out, gotQuery(out.taken.length, made));
  return redirect(`${back.replace(/#thread$/, "")}${back.includes("?") ? "&" : "?"}${gotQuery(out.taken.length, made)}#thread`);
}

/** POST /<client>/needs/<id>/draft {slot_id, text}: what the member has typed, kept. */
export async function draftTask(p: Page, id: string, body: Record<string, unknown>): Promise<Response> {
  const b = await memberTask(p, id);
  await saveDraft(p.c, b.id, body.slot_id, body.text);
  return new Response(null, { status: 204 });
}

/** POST /<client>/needs/<id>/suggest {slot_id, text}: a version of the lines that fits, or none. */
export async function suggestTask(p: Page, id: string, body: Record<string, unknown>, key: string | undefined, fetcher: Fetcher = fetch): Promise<Response> {
  const b = await memberTask(p, id);
  if (!key) throw new HttpError(503, "suggest", "suggestions are not set up on this server");
  const text = await suggest(p.c, b.id, body.slot_id, body.text, gemini(key, fetcher));
  return Response.json({ text });
}

// the boxes in the browser: the word count, the duration, the required words ticking off, the
// draft kept as they type, a suggestion fetched and put in the box only when they choose it
const LINES_JS = `(()=>{const RATE=${WORDS_PER_SEC};for(const f of document.querySelectorAll('.nform')){const url=f.action;
const n=t=>t.trim().split(/\\s+/).filter(w=>/[\\p{L}\\p{N}]/u.test(w)).length;
for(const box of f.querySelectorAll('.nbox')){const ta=box.querySelector('textarea'),wc=box.querySelector('.wc'),du=box.querySelector('.dur'),min=+box.dataset.min||0,max=+box.dataset.max||0,slot=box.dataset.slot;let tm;
 const draw=()=>{const k=n(ta.value);wc.textContent=k+(max?' / '+min+'–'+max:'')+' words';wc.className='wc'+(max&&(k<min||k>max)?' off':k?' ok':'');du.textContent='≈ '+Math.round(k/RATE)+' s';
  const low=ta.value.toLowerCase();for(const li of box.querySelectorAll('.nticks li'))li.classList.toggle('on',low.includes(li.dataset.w.toLowerCase()));};
 const keep=()=>{clearTimeout(tm);tm=setTimeout(()=>fetch(url+'/draft',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({slot_id:slot,text:ta.value})}).catch(()=>{}),700);};
 const send=()=>fetch(url+'/draft',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({slot_id:slot,text:ta.value})}).catch(()=>{});
 ta.addEventListener('input',()=>{draw();const dr=box.querySelector('.ndraft');if(dr&&!dr.hidden){dr.hidden=true;clearTimeout(tm);send();}else keep();});draw();
 const sug=box.querySelector('.nsug'),btn=box.querySelector('[data-suggest]');
 btn.addEventListener('click',async()=>{btn.disabled=true;sug.hidden=false;sug.querySelector('.nsugt').textContent='Writing a version…';sug.querySelector('[data-use]').hidden=true;
  try{const r=await fetch(url+'/suggest',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({slot_id:slot,text:ta.value})});const j=r.ok?await r.json():{};
   sug.querySelector('.nsugt').textContent=j.text||'No version fitted this time. Try again, or write it yourself.';sug.querySelector('[data-use]').hidden=!j.text;}
  catch(_){sug.querySelector('.nsugt').textContent='Could not reach the writer. Try again.';}btn.disabled=false;});
 sug.querySelector('[data-use]').addEventListener('click',()=>{ta.value=sug.querySelector('.nsugt').textContent;sug.hidden=true;ta.dispatchEvent(new Event('input'));ta.focus();});}}})();`;
