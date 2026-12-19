// A member answers a spoken-lines task in their own words, in its conversation or their video's
// (#138): free text or a voice note. Tachyon reads which lines go to which video, checks each with the
// form's own rules (src/lines.ts check), and shows "Here is what I understood. Use it?" Nothing is
// used until the member confirms: confirming is the form's own submit, through the same checks. The
// lines are only ever the member's own words: a reading that changes them, or that can't tell which
// video they are for, goes to the Tachyon team with the whole conversation, and the member is told
// they need not send it again.

import { blocker, blockersOf, move, type Blocker, type BlockerVideo } from "./blockers.ts";
import type { Ctx } from "./db.ts";
import type { Fetcher } from "./graph.ts";
import { HttpError } from "./http.ts";
import { check, rulesOf, type Problem } from "./lines.ts";
import { system } from "./threads.ts";

type Part = { text: string } | { inline_data: { mime_type: string; data: string } };
export type Ask = (model: string, parts: Part[]) => Promise<{ status: number; text: string }>;
const MODELS = ["gemini-flash-latest", "gemini-flash-lite-latest"]; // as src/lines.ts: the second when the first is out of quota
const CALL_MS = 12_000; // one call's limit: the member's message waits on it

/** Gemini's generateContent, with any parts (a voice note inline); `fetcher` for the tests. */
export function geminiParts(key: string, fetcher: Fetcher = fetch): Ask {
  return async (model, parts) => {
    let r: Response;
    try {
      r = await fetcher(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ contents: [{ role: "user", parts }] }),
        signal: AbortSignal.timeout(CALL_MS),
      });
    } catch {
      return { status: 504, text: "" }; // too slow, or no network: the next model, then nothing decided
    }
    if (!r.ok) return { status: r.status, text: "" };
    const j = (await r.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return { status: 200, text: (j.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim() };
  };
}

async function first(ask: Ask, parts: Part[]): Promise<string | null> {
  for (const model of MODELS) {
    const g = await ask(model, parts);
    if (g.status === 200) return g.text;
    if (g.status !== 429 && g.status < 500) return null;
  }
  return null;
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A voice note's words, as said; null when it could not be heard. */
export async function hear(bytes: Uint8Array, type: string, ask: Ask): Promise<string | null> {
  const text = await first(ask, [
    { text: "Transcribe this voice note exactly as it is said, in its own language. Answer with the spoken words only, nothing else." },
    { inline_data: { mime_type: type, data: base64(bytes) } },
  ]);
  return text ? text.replace(/\s+/g, " ").trim() : null;
}

const PART = "\u2029"; // between what they typed and what was heard: a run never crosses it
const norm = (w: string): string => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** The lines exactly as the member wrote them: `lines` must be one unbroken run of the words they
    said, inside one part of it (what they typed, or what was heard: nothing added, changed, dropped
    or joined from elsewhere; a line break inside a part is only a line break), and not
    words already given to another video (`used`, filled in). The run is taken from what they said,
    as they wrote it. null when it is not. */
export function theirs(lines: string, said: string, used: Set<string> = new Set()): string | null {
  const want = lines.split(/\s+/).map(norm).filter(Boolean);
  if (!want.length) return null;
  for (const [n, line] of said.split(PART).entries()) {
    const raw = line.split(/\s+/).filter((w) => norm(w));
    const s = raw.map(norm);
    for (let i = 0; i + want.length <= s.length; i++) {
      if (!want.every((w, k) => s[i + k] === w)) continue;
      const at = Array.from({ length: want.length }, (_, k) => `${n}:${i + k}`);
      if (at.some((x) => used.has(x))) continue;
      for (const x of at) used.add(x);
      return raw.slice(i, i + want.length).join(" ");
    }
  }
  return null;
}

export interface Reading {
  values: { slot_id: string; title: string; text: string }[]; // fit their video's rules: offered to confirm
  problems: { title: string; problems: Problem[] }[]; // read, but do not fit: what to change
}

const titleOf = (v: BlockerVideo, i: number): string => (typeof v.need.title === "string" && v.need.title ? v.need.title : `Video ${i + 1}`);

/** Which of the task's open videos the member's words are for: "unclear" when it can't be told or
    they asked something (a person reads it), "nothing" for a thanks or an OK, null when the writer
    could not be reached (nothing is decided). */
export async function read(b: Blocker, said: string, ask: Ask): Promise<Reading | "unclear" | "nothing" | null> {
  const open = b.videos.filter((v) => v.resolved_at == null);
  if (!open.length) return null;
  const list = open.map((v, i) => {
    const r = rulesOf(v);
    const need = v.need as { hook?: unknown };
    return [`Video ${i + 1}: ${titleOf(v, i)}`, typeof need.hook === "string" && need.hook ? `  on screen as they start: ${need.hook}` : "",
      r.must.length ? `  must say: ${r.must.join(", ")}` : "", r.min != null ? `  ${r.min} to ${r.max} words` : ""].filter(Boolean).join("\n");
  }).join("\n");
  const text = await first(ask, [{ text: [
    "A person sent the message below in answer to a request: write the lines you say to camera in each of these videos.",
    list,
    `Their message:\n${said}`,
    "Find the lines they wrote for each video. Copy them exactly as written: never change, add, fix or translate a word. Leave out a video they wrote nothing for.",
    `If the message is only a thanks, an OK or a greeting, with no question and no lines, set "nothing" to true.`,
    `If you can't tell which lines go to which video, or the message asks something or is not lines for these videos, set "unclear" to true.`,
    `Answer with JSON only: {"nothing": false, "unclear": false, "videos": [{"video": 1, "lines": "..."}]}`,
  ].join("\n\n") }]);
  if (!text) return null;
  let j: { nothing?: unknown; unclear?: unknown; videos?: unknown };
  try {
    j = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? "");
  } catch {
    return "unclear";
  }
  if (j.nothing === true && j.unclear !== true && (!Array.isArray(j.videos) || !j.videos.length)) return "nothing";
  if (j.unclear !== false || !Array.isArray(j.videos) || !j.videos.length) return "unclear";
  const out: Reading = { values: [], problems: [] };
  const seen = new Set<number>();
  const used = new Set<string>(); // the words already given to a video, by line and place
  for (const x of j.videos as { video?: unknown; lines?: unknown }[]) {
    const n = Number(x.video);
    if (!Number.isInteger(n) || n < 1 || n > open.length || seen.has(n) || typeof x.lines !== "string" || !x.lines.trim()) return "unclear";
    const lines = theirs(x.lines, said, used);
    if (!lines) return "unclear"; // not their words as they wrote them, or words given to two videos: a person reads it
    seen.add(n);
    const v = open[n - 1]!;
    const bad = check(lines, rulesOf(v));
    if (bad.length) out.problems.push({ title: titleOf(v, n - 1), problems: bad });
    else out.values.push({ slot_id: v.slot_id, title: titleOf(v, n - 1), text: lines });
  }
  return out;
}

/** The open spoken-lines task a thread is about: the task itself, or the one holding the video. */
async function taskOf(c: Ctx, target: string): Promise<Blocker | null> {
  const [kind, id] = target.split(":") as [string, string];
  const all = kind === "task" ? [await blocker(c, Number(id))] : await blockersOf(c, id);
  return all.find((b) => b.type === "missing_spoken_lines" && b.assignee === "member" && ["open", "escalated"].includes(b.status)) ?? null;
}

/** After a member's message on a thread: read it and offer what was understood, or pass it to the
    team. Never fails the message itself: that is sent already. */
export async function understand(c: Ctx, target: string, message: number, body: string, file: { bytes: Uint8Array; type: string } | null, ask: Ask): Promise<void> {
  try {
    const b = await taskOf(c, target);
    if (!b) return;
    const voice = file?.type.startsWith("audio/") ? await hear(file.bytes, file.type, ask) : null;
    const said = [body.trim(), voice ?? ""].filter(Boolean).join(PART);
    if (!said) return; // an image, or a voice note that could not be heard: a person reads it
    const r = await read(b, said, ask);
    if (!r || r === "nothing") return; // the writer could not be reached, or a thanks: the message stands in the conversation
    if (r === "unclear") {
      if (b.status === "open") {
        await move(c, b.id, "escalated", "system", { why: "a message Tachyon could not read", message });
        await system(c, target, "I passed this to the Tachyon team. They'll answer you here. You don't need to send it again.");
      }
      return;
    }
    if (r.values.length) {
      await c.env.DB.prepare("INSERT OR IGNORE INTO proposals (client, blocker_id, message_id, heard, value, status, at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
        .bind(c.client, b.id, message, voice, JSON.stringify(r.values), c.now).run();
    }
    if (r.problems.length) {
      await system(c, target, r.problems.map((p) => `${p.title}: ${p.problems.map((x) => x.message).join(" ")}`).join("\n"));
    }
  } catch (e) {
    console.error("understand", target, e);
  }
}

export interface Proposal {
  id: number;
  blocker_id: number;
  message_id: number;
  heard: string | null;
  values: { slot_id: string; title: string; text: string }[];
  status: "pending" | "applied" | "dismissed";
}

/** The proposals made from these messages of this client's. */
export async function proposalsOf(c: Ctx, messages: number[]): Promise<Map<number, Proposal>> {
  if (!messages.length) return new Map();
  const rows = (await c.env.DB.prepare(`SELECT id, blocker_id, message_id, heard, value, status FROM proposals WHERE client = ? AND message_id IN (${messages.map(() => "?").join(",")})`)
    .bind(c.client, ...messages).all<Omit<Proposal, "values"> & { value: string }>()).results;
  return new Map(rows.map((r) => [r.message_id, { ...r, values: JSON.parse(r.value) }]));
}

/** One pending proposal of this client's, for the task it is about. */
export async function pending(c: Ctx, id: unknown): Promise<Proposal> {
  const n = Number(id);
  const r = Number.isInteger(n) ? await c.env.DB.prepare("SELECT id, blocker_id, message_id, heard, value, status FROM proposals WHERE id = ? AND client = ?").bind(n, c.client).first<Omit<Proposal, "values"> & { value: string }>() : null;
  if (!r) throw new HttpError(404, "proposal", "no such proposal");
  return { ...r, values: JSON.parse(r.value) };
}

/** Mark a proposal done with: applied (it was confirmed) or dismissed. Once only. */
export async function close(c: Ctx, id: number, to: "applied" | "dismissed"): Promise<boolean> {
  const r = await c.env.DB.prepare("UPDATE proposals SET status = ? WHERE id = ? AND client = ? AND status = 'pending'").bind(to, id, c.client).run();
  return r.meta.changes > 0;
}
