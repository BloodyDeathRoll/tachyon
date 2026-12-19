// The spoken lines a member writes for a `missing_spoken_lines` task (src/blockers.ts): the rules
// one video's lines must meet, what is wrong with a try, said in the member's language, and the
// lines taken in: written into the video's plan (meta.json `voiceover_script`) and the video
// resolved on its task. A try that does not fit is never taken: the member writes it again, or
// asks for a version Tachyon writes to the same rules, which is only a suggestion until they
// submit it themselves. Drafts are kept as they type, per video, until the lines are in.

import { blocker, move, settle, type Blocker, type BlockerVideo } from "./blockers.ts";
import { files, type Ctx } from "./db.ts";
import type { Fetcher } from "./graph.ts";
import { HttpError } from "./http.ts";
import { system } from "./threads.ts";

export type Lang = "he" | "en";
export interface Rules {
  min: number | null; // fewest words, when the plan gave a timing
  max: number | null;
  must: string[]; // words that appear exactly as written
  lang: Lang;
}
export interface Problem {
  code: "empty" | "short" | "long" | "missing";
  message: string; // what to change, in the member's language
}

export const MAX_CHARS = 2000;
export const WORDS_PER_SEC = 2.4; // the midpoint of spine/validate.py's 2.0-2.8: the duration shown
const HEBREW = /[֐-׿]/;
const MODELS = ["gemini-flash-latest", "gemini-flash-lite-latest"]; // the key's own model list (v1beta/models): the second when the first is out of quota
const TRIES = 3;

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : []);

/** The rules of one video's lines, from what the plan asked for (blocker_videos.need). The
    language is the plan's: Hebrew when its hook or words are. */
export function rulesOf(v: BlockerVideo): Rules {
  const need = v.need as { hook?: unknown; must_say?: unknown; words?: unknown };
  const must = strs(need.must_say);
  const w = Array.isArray(need.words) && need.words.length === 2 && need.words.every((n) => Number.isInteger(n) && (n as number) > 0) ? (need.words as number[]) : null;
  const lang: Lang = HEBREW.test(`${typeof need.hook === "string" ? need.hook : ""} ${must.join(" ")}`) ? "he" : "en";
  return { min: w ? Math.min(w[0]!, w[1]!) : null, max: w ? Math.max(w[0]!, w[1]!) : null, must, lang };
}

/** Words as they are spoken: each run between spaces with a letter or a digit in it. */
export function count(text: string): number {
  return text.trim().split(/\s+/).filter((t) => /[\p{L}\p{N}]/u.test(t)).length;
}

/** The required words that are not in the lines exactly as written (Latin letters: any case). */
export function missingWords(text: string, must: string[]): string[] {
  const t = text.toLowerCase();
  return must.filter((w) => !t.includes(w.toLowerCase()));
}

/** What the member reads before writing: how many words, which must appear, how long it runs. */
export function asked(r: Rules): string {
  const words = r.must.map((w) => `"${w}"`).join(r.lang === "he" ? " ו-" : " and ");
  if (r.lang === "he") {
    return [r.min != null ? `${r.min} עד ${r.max} מילים, בערך ${Math.round(r.min / WORDS_PER_SEC)}-${Math.round(r.max! / WORDS_PER_SEC)} שניות.` : "",
      r.must.length ? `חייבות להופיע בדיוק כך: ${words}.` : ""].filter(Boolean).join(" ");
  }
  return [r.min != null ? `${r.min} to ${r.max} words, about ${Math.round(r.min / WORDS_PER_SEC)}-${Math.round(r.max! / WORDS_PER_SEC)} seconds.` : "",
    r.must.length ? `It must include, exactly as written: ${words}.` : ""].filter(Boolean).join(" ");
}

/** What is wrong with a try, each said as what to change. Empty: it fits. */
export function check(text: string, r: Rules): Problem[] {
  const he = r.lang === "he";
  if (!text.trim()) return [{ code: "empty", message: he ? "כתבו את השורות שתגידו בסרטון." : "Write the lines you say in the video." }];
  const out: Problem[] = [];
  const n = count(text);
  if (r.min != null && n < r.min) out.push({ code: "short", message: he ? `יש כאן ${n} מילים וצריך ${r.min} עד ${r.max}: הוסיפו עוד ${r.min - n}.` : `This is ${n} words and it needs ${r.min} to ${r.max}: add ${r.min - n} more.` });
  if (r.max != null && n > r.max) out.push({ code: "long", message: he ? `יש כאן ${n} מילים וצריך ${r.min} עד ${r.max}: קצרו ב-${n - r.max}.` : `This is ${n} words and it needs ${r.min} to ${r.max}: cut ${n - r.max}.` });
  const gone = missingWords(text, r.must);
  if (gone.length) {
    const list = gone.map((w) => `"${w}"`).join(he ? ", " : ", ");
    out.push({ code: "missing", message: he ? `חסר: ${list}. כתבו את זה בדיוק כך.` : `Missing: ${list}. Write it exactly like that.` });
  }
  return out;
}

/** The task, a member's spoken-lines one, still waiting; else a 404 or a 409. */
async function linesTask(c: Ctx, id: number): Promise<Blocker> {
  const b = await blocker(c, id);
  if (b.type !== "missing_spoken_lines" || b.assignee !== "member") throw new HttpError(404, "blocker", `no task ${id}`);
  if (!["open", "escalated"].includes(b.status)) throw new HttpError(409, "closed", "this task is closed: nothing more is needed");
  return b;
}

function videoOf(b: Blocker, slot: string): BlockerVideo {
  const v = b.videos.find((x) => x.slot_id === slot);
  if (!v) throw new HttpError(404, "slot", `no video ${slot} on this task`);
  return v;
}

export interface Draft {
  text: string;
  ours: boolean; // written by Tachyon before they wrote: shown as a draft until they change it
}

/** The drafts of a task's videos, by slot. */
export async function drafts(c: Ctx, id: number): Promise<Map<string, Draft>> {
  const rows = (await c.env.DB.prepare("SELECT slot_id, text, made_by FROM blocker_drafts WHERE blocker_id = ? AND client = ?").bind(id, c.client).all<{ slot_id: string; text: string; made_by: string | null }>()).results;
  return new Map(rows.map((r) => [r.slot_id, { text: r.text, ours: r.made_by === "tachyon" && r.text !== "" }]));
}

/** Keep what the member has typed so far for one video. */
export async function saveDraft(c: Ctx, id: number, slot: unknown, text: unknown): Promise<void> {
  if (typeof slot !== "string" || typeof text !== "string" || text.length > MAX_CHARS) throw new HttpError(400, "draft", `a draft is {slot_id, text} of at most ${MAX_CHARS} characters`);
  const b = await linesTask(c, id);
  const v = videoOf(b, slot);
  if (v.resolved_at != null) return;   // its lines are in: nothing to keep
  await c.env.DB.prepare("INSERT INTO blocker_drafts (blocker_id, client, slot_id, text, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(blocker_id, slot_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at, made_by = NULL")
    .bind(id, c.client, slot, text, c.now).run();
}

export interface Outcome {
  taken: string[]; // the videos whose lines are in now
  problems: Record<string, Problem[]>; // the videos whose try was not taken, and why
  texts: Record<string, string>; // what was sent, to show it again
  blocker: Blocker;
}

/** The member's lines for some of the task's videos. Each one that fits is written into its
    video's plan and resolved on the task, with its audit row; one that does not is not taken.
    The same lines sent twice change nothing the second time. */
export async function submit(c: Ctx, id: number, given: Record<string, string>, actor: "member" | "operator" = "member"): Promise<Outcome> {
  const b = await linesTask(c, id);
  const out: Outcome = { taken: [], problems: {}, texts: {}, blocker: b };
  for (const [slot, raw] of Object.entries(given)) {
    const v = videoOf(b, slot);
    if (v.resolved_at != null) continue;   // already in (a second submit): nothing to do
    const text = raw.replace(/\s+/g, " ").trim().slice(0, MAX_CHARS);
    out.texts[slot] = raw;
    const bad = check(text, rulesOf(v));
    if (bad.length) {
      out.problems[slot] = bad;
      continue;
    }
    const meta = JSON.parse((await files(c, slot))["meta.json"] ?? "{}") as Record<string, unknown>;
    meta.voiceover_script = text;   // the plan's lines now: the PC voices these (spine/week.py produce)
    const value = JSON.stringify({ text });
    const DB = c.env.DB;
    const res = await DB.batch([
      DB.prepare("UPDATE blocker_videos SET value = ?, resolved_at = ? WHERE blocker_id = ? AND client = ? AND slot_id = ? AND resolved_at IS NULL").bind(value, c.now, id, c.client, slot),
      DB.prepare("INSERT INTO blocker_events (blocker_id, client, at, by, actor, what, old, new, detail) SELECT ?, ?, ?, ?, ?, 'supplied', NULL, ?, ? WHERE changes() = 1")
        .bind(id, c.client, c.now, c.by, actor, slot, value),   // the operator's lines for a member: audited as theirs
      // the plan takes the lines only with the row that took them now (a race lost: neither)
      DB.prepare("INSERT INTO post_files (client, slot_id, name, text, updated_by, updated_at) SELECT ?, ?, 'meta.json', ?, ?, ? WHERE EXISTS (SELECT 1 FROM blocker_videos WHERE blocker_id = ? AND client = ? AND slot_id = ? AND resolved_at = ? AND value = ?)"
        + " ON CONFLICT(client, slot_id, name) DO UPDATE SET text = excluded.text, updated_by = excluded.updated_by, updated_at = excluded.updated_at")
        .bind(c.client, slot, JSON.stringify(meta, null, 2) + "\n", c.by, c.now, id, c.client, slot, c.now, value),
      DB.prepare("DELETE FROM blocker_drafts WHERE blocker_id = ? AND client = ? AND slot_id = ?").bind(id, c.client, slot),
    ]);
    if (res[0]!.meta.changes === 1) {
      out.taken.push(slot);
      await system(c, `video:${slot}`, "Your lines are in.");
    }
  }
  if (out.taken.length) await system(c, `task:${id}`, `Lines received for ${out.taken.length === 1 ? "1 video" : `${out.taken.length} videos`}.`);
  if (Object.keys(out.problems).length) await rejected(c, b, actor, Object.keys(out.problems));
  out.blocker = out.taken.length ? await settle(c, id, actor) : await blocker(c, id);
  return out;
}

export const ESCALATE_AFTER = 3; // tries that did not fit before the operator is asked to look

/** A try that did not fit, in the audit trail; the third one on the task escalates it to the operator. */
async function rejected(c: Ctx, b: Blocker, actor: string, slots: string[]): Promise<void> {
  await c.env.DB.prepare("INSERT INTO blocker_events (blocker_id, client, at, by, actor, what, old, new, detail) VALUES (?, ?, ?, ?, ?, 'rejected', NULL, NULL, ?)")
    .bind(b.id, c.client, c.now, c.by, actor, JSON.stringify({ videos: slots })).run();
  // the tries since the task last came back from the team: a reopened task starts counting again
  const n = (await c.env.DB.prepare("SELECT count(*) AS n FROM blocker_events WHERE blocker_id = ?1 AND client = ?2 AND what = 'rejected'"
    + " AND id > COALESCE((SELECT max(id) FROM blocker_events WHERE blocker_id = ?1 AND client = ?2 AND what = 'status' AND old = 'escalated'), 0)").bind(b.id, c.client).first<{ n: number }>())?.n ?? 0;
  if (n >= ESCALATE_AFTER && b.status === "open") {
    await move(c, b.id, "escalated", "system", { why: `${n} tries did not fit` });
    await system(c, `task:${b.id}`, "This did not fit a few times, so the Tachyon team will look at it with you here.");
  }
}

type Generate = (model: string, prompt: string) => Promise<{ status: number; text: string }>;

/** Gemini's generateContent with the Worker's key; `fetcher` for the tests. */
export function gemini(key: string, fetcher: Fetcher = fetch): Generate {
  return async (model, prompt) => {
    const r = await fetcher(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }] }),
    });
    if (!r.ok) return { status: r.status, text: "" };
    const j = (await r.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return { status: 200, text: (j.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim() };
  };
}

/** A version of one video's lines that meets its rules, written from the video's own plan: a
    suggestion the member may use, change or ignore. Null when no try fitted. */
export async function suggest(c: Ctx, id: number, slot: unknown, attempt: unknown, generate: Generate): Promise<string | null> {
  if (typeof slot !== "string") throw new HttpError(400, "slot_id", "slot_id is the video");
  const b = await linesTask(c, id);
  const v = videoOf(b, slot);
  const r = rulesOf(v);
  const need = v.need as { title?: unknown; hook?: unknown };
  const caption = ((await files(c, slot))["caption.txt"] ?? "").slice(0, 2200);
  const theirs = typeof attempt === "string" && attempt.trim() ? attempt.trim().slice(0, MAX_CHARS) : "";
  const prompt = [
    `Write the lines a person says to camera in one Instagram Reel, in ${r.lang === "he" ? "Hebrew" : "English"}, in the first person, as they would say them out loud.`,
    r.min != null ? `Between ${r.min} and ${r.max} words.` : "",
    r.must.length ? `Use each of these exactly as written: ${r.must.map((w) => `"${w}"`).join(", ")}.` : "",
    typeof need.hook === "string" && need.hook ? `The line on screen as they start: ${need.hook}` : "",
    caption ? `The post's caption, for what the video is about (do not repeat it word for word):\n${caption}` : "",
    theirs ? `Their own try, to keep their voice and wording where it fits:\n${theirs}` : "",
    "Plain spoken words, short sentences, no em dashes, no hashtags, no emoji, no quotation marks. Answer with the lines only.",
  ].filter(Boolean).join("\n\n");
  for (let i = 0; i < TRIES; i++) {
    let text = "";
    for (const model of MODELS) {
      const g = await generate(model, prompt);
      if (g.status === 200) {
        text = g.text;
        break;
      }
      if (g.status !== 429 && g.status < 500) throw new HttpError(502, "suggest", `the writer refused (${g.status})`);
    }
    text = text.replace(/^["“”']+|["“”']+$/g, "").replace(/\s+/g, " ").trim();
    if (text && !check(text, r).length) return text;
  }
  return null;
}

export const DRAFTS_PER_HOUR = 3; // videos drafted in one hourly look: each is up to TRIES x MODELS calls
export const DRAFT_COST = TRIES * MODELS.length + 4; // subrequests one video's draft may take: the calls and the reads
export const DRAFT_RETRY_MS = 6 * 60 * 60 * 1000; // a video the writer could not answer for is asked again after this

/** Before a member writes: for each video of an open spoken-lines task that has nothing in its box,
    a version that already fits, kept as Tachyon's draft. It is never applied: the member edits it or
    submits it as it is, through the same checks as their own. Never over what they typed. A video
    the writer answered but no version fitted is marked tried (an empty draft) and not asked again;
    one it could not answer for (refused, out of quota) is marked to retry and asked again after
    DRAFT_RETRY_MS, behind the videos never tried, so it never holds the others up. */
export async function draftLines(env: Ctx["env"], now: number, generate: Generate, budget: { has(n: number): boolean } = { has: () => true }): Promise<string[]> {
  const rows = (await env.DB.prepare(
    `SELECT b.id, b.client, v.slot_id FROM blockers b JOIN blocker_videos v ON v.blocker_id = b.id AND v.client = b.client
     LEFT JOIN blocker_drafts d ON d.blocker_id = b.id AND d.slot_id = v.slot_id
     WHERE b.type = 'missing_spoken_lines' AND b.assignee = 'member' AND b.status = 'open' AND v.resolved_at IS NULL
       AND (d.blocker_id IS NULL OR (d.made_by = 'retry' AND d.updated_at <= ?))
     ORDER BY d.blocker_id IS NOT NULL, d.updated_at, b.id, v.slot_id LIMIT ?`).bind(now - DRAFT_RETRY_MS, DRAFTS_PER_HOUR).all<{ id: number; client: string; slot_id: string }>()).results;
  const out: string[] = [];
  const keep = (r: { id: number; client: string; slot_id: string }, text: string, by: "tachyon" | "retry") =>
    env.DB.prepare(`INSERT INTO blocker_drafts (blocker_id, client, slot_id, text, updated_at, made_by) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(blocker_id, slot_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at, made_by = excluded.made_by
      WHERE blocker_drafts.made_by = 'retry'`).bind(r.id, r.client, r.slot_id, text, now, by).run();   // never over what they typed
  for (const r of rows) {
    if (!budget.has(DRAFT_COST)) break; // the next hour takes the rest
    const c: Ctx = { env, client: r.client, by: null, now };
    let answered = false;
    const watched: Generate = async (model, prompt) => {
      const g = await generate(model, prompt);
      if (g.status === 200) answered = true;
      return g;
    };
    let text: string | null;
    try {
      text = await suggest(c, r.id, r.slot_id, "", watched);
    } catch (e) {
      await keep(r, "", "retry");
      out.push(`${r.client} ${r.slot_id}: ${(e as { detail?: string | null }).detail ?? (e instanceof Error ? e.message : e)}`);
      continue;
    }
    if (!text && !answered) {
      await keep(r, "", "retry");
      out.push(`${r.client} ${r.slot_id}: no answer from the writer`);
      continue;
    }
    await keep(r, text ?? "", "tachyon");
    out.push(`${r.client} ${r.slot_id}: ${text ? "drafted" : "none fits"}`);
  }
  return out;
}
