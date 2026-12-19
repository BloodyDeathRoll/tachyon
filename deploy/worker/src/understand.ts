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
import { cardOf, parseCard, type Json } from "./card.ts";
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
    const raw = line.split(/\s+/).filter(Boolean);
    const idx = raw.flatMap((w, i) => (norm(w) ? [i] : [])); // the words, by place: "&" or "-" between them is kept, never matched
    const s = idx.map((i) => norm(raw[i]!));
    for (let i = 0; i + want.length <= s.length; i++) {
      if (!want.every((w, k) => s[i + k] === w)) continue;
      const at = Array.from({ length: want.length }, (_, k) => `${n}:${i + k}`);
      if (at.some((x) => used.has(x))) continue;
      for (const x of at) used.add(x);
      return raw.slice(idx[i]!, idx[i + want.length - 1]! + 1).join(" "); // as they wrote it, "Ben & Jerry's" whole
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

const CARD_WORDS = new Set(["missing_closing_card", "missing_link_or_destination"]); // answered in words: a logo is a file, in the card's form

/** The open task a thread is about, answered in words: the task itself, or the one holding the
    video (its spoken lines first, then the account's card). */
async function taskOf(c: Ctx, target: string): Promise<Blocker | null> {
  const [kind, id] = target.split(":") as [string, string];
  const all = (kind === "task" ? [await blocker(c, Number(id))] : await blockersOf(c, id))
    .filter((b) => b.assignee === "member" && ["open", "escalated"].includes(b.status));
  return all.find((b) => b.type === "missing_spoken_lines") ?? all.find((b) => CARD_WORDS.has(b.type)) ?? null;
}

export interface CardReading {
  given: Record<string, string>; // only what the member gave: merged over the card as it is when they confirm (cardFields)
  shown: { label: string; text: string }[]; // what the member is asked to confirm, over the card as it was read
}

const KIND_LABEL: Record<string, string> = { link_in_bio: "The link in your bio", website_url: "Website", whatsapp: "WhatsApp", other: "Other" };

/** The card form's fields: what the member gave, over the card as it is (the rest kept: the name,
    the call to action, where it leads, the handle, colours and font). */
export function cardFields(given: Record<string, string>, grants: Json): Record<string, string> {
  const before = cardOf(grants) ?? {};
  const d = (before.destination ?? {}) as Json;
  const keep = (v: unknown) => (typeof v === "string" ? v : "");
  const colors = before.colors;
  return {
    brand: given.brand ?? keep(before.brand), cta: given.cta ?? keep(before.cta),
    kind: given.kind ?? keep(d.kind),
    value: given.value ?? (given.kind && given.kind !== keep(d.kind) ? "" : keep(d.value)), // the same place, no new address: the one it has
    handle: given.handle ?? keep(before.handle),
    ...(Array.isArray(colors) ? { colors: colors.join(",") } : { colors_pref: "none" }),
    ...(typeof before.font === "string" && before.font !== "none" ? { font: before.font } : { font_pref: "none" }),
  };
}

/** The card form's own check (src/card.ts parseCard) of these fields: what to change, or none. */
export function cardErrors(fields: Record<string, string>, grants: Json): string[] {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return Object.values(parseCard(form, cardOf(grants)).errors);
}

const QUOTES = /^["'“”‘’«»]+|["'“”‘’«»]+$/g;

/** A value as they wrote it, less what wraps it in the sentence: quotes, and a comma, full stop,
    semicolon or colon after it. Brackets only when unmatched. A handle's "_" and a name's "!" stay. */
export function unwrap(v: string): string {
  let out = v.replace(QUOTES, "").replace(/[,.;:]+$/, "").replace(QUOTES, "");
  if (out.startsWith("(") && !out.includes(")")) out = out.slice(1);
  if (out.endsWith(")") && !out.includes("(")) out = out.slice(0, -1);
  return out.trim();
}

/** The account's closing card in the member's own words: the name, the call to action, where it
    leads and the handle, each one their own words, checked with the card form's own rules over the
    card as it is. "unclear" when it can't be told, "nothing" for a thanks, null when the writer
    could not be reached; `errors` when it was read but does not fit. */
export async function readCard(grants: Json, said: string, ask: Ask): Promise<CardReading | { errors: string[] } | "unclear" | "nothing" | null> {
  const text = await first(ask, [{ text: [
    "A person sent the message below in answer to a request: define the closing card at the end of your videos. It has your brand name as it should appear, a call to action, where the call to action leads (the link in your Instagram bio, a website, a WhatsApp number, or something else), and optionally your Instagram handle.",
    `Their message:\n${said}`,
    "Find what they gave. Copy each value exactly as written: never change, add, fix or translate a word. Leave out what they did not give.",
    `If the message is only a thanks, an OK or a greeting, set "nothing" to true. If it asks something, or you can't tell what is what, set "unclear" to true.`,
    `Answer with JSON only: {"nothing": false, "unclear": false, "brand": "...", "cta": "...", "leads_to": "link_in_bio" | "website_url" | "whatsapp" | "other", "address": "...", "handle": "..."}`,
  ].join("\n\n") }]);
  if (!text) return null;
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(/\{[\s\S]*\}/.exec(text)?.[0] ?? "");
  } catch {
    return "unclear";
  }
  const got = (k: string) => (typeof j[k] === "string" && (j[k] as string).trim() ? (j[k] as string).trim() : "");
  if (j.nothing === true && j.unclear !== true && !got("brand") && !got("cta") && !got("address") && !got("leads_to") && !got("handle")) return "nothing";
  if (j.unclear === true) return "unclear";
  const used = new Set<string>();
  const own = (k: string): string | null | undefined => {   // undefined: not given; null: not their words
    if (!got(k)) return undefined;
    const w = theirs(got(k), said, used);
    return w === null ? null : unwrap(w);
  };
  const brand = own("brand");
  const cta = own("cta");
  const handle = own("handle");
  const kind = got("leads_to");
  let value = own("address");
  if (brand === null || cta === null || handle === null || value === null) return "unclear"; // not their words as they wrote them: a person reads it
  if (kind && !["link_in_bio", "website_url", "whatsapp", "other"].includes(kind)) return "unclear";
  if (value !== undefined && (!kind || kind === "link_in_bio")) return "unclear"; // an address with nowhere it leads: a person reads it
  if (kind === "website_url" && value && !/^https?:\/\//i.test(value)) value = `https://${value}`; // "acme.example" is the address they mean
  const given: Record<string, string> = {};
  if (brand !== undefined) given.brand = brand;
  if (cta !== undefined) given.cta = cta;
  if (handle !== undefined) given.handle = handle;
  if (kind) given.kind = kind;
  if (kind && value !== undefined) given.value = value;
  if (!Object.keys(given).length) return "unclear";
  const fields = cardFields(given, grants);
  const errors = cardErrors(fields, grants);
  if (errors.length) return { errors };
  const shown = [{ label: "Name", text: fields.brand! }, { label: "Call to action", text: fields.cta! },
    { label: "Leads to", text: fields.kind === "link_in_bio" ? KIND_LABEL.link_in_bio! : `${KIND_LABEL[fields.kind!] ?? fields.kind}: ${fields.value}` },
    ...(fields.handle ? [{ label: "Handle", text: fields.handle.startsWith("@") ? fields.handle : `@${fields.handle}` }] : [])];
  return { given, shown };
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
    if (CARD_WORDS.has(b.type)) return await understandCard(c, b, target, message, said, voice, ask);
    const r = await read(b, said, ask);
    if (!r || r === "nothing") return; // the writer could not be reached, or a thanks: the message stands in the conversation
    if (r === "unclear") return toTeam(c, b, target, message);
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

async function toTeam(c: Ctx, b: Blocker, target: string, message: number): Promise<void> {
  if (b.status !== "open") return; // with the team already
  await move(c, b.id, "escalated", "system", { why: "a message Tachyon could not read", message });
  await system(c, target, "I passed this to the Tachyon team. They'll answer you here. You don't need to send it again.");
}

async function understandCard(c: Ctx, b: Blocker, target: string, message: number, said: string, voice: string | null, ask: Ask): Promise<void> {
  const row = await c.env.DB.prepare("SELECT grants FROM clients WHERE id = ?").bind(c.client).first<{ grants: string | null }>();
  let grants: Json = {};
  try {
    grants = JSON.parse(row?.grants || "{}") ?? {};
  } catch {
    // unreadable grants: read as an account with no card yet
  }
  const r = await readCard(grants, said, ask);
  if (!r || r === "nothing") return;
  if (r === "unclear") return toTeam(c, b, target, message);
  if ("errors" in r) {
    await system(c, target, `Almost: ${r.errors.join(" ")}`);
    return;
  }
  await c.env.DB.prepare("INSERT OR IGNORE INTO proposals (client, blocker_id, message_id, heard, value, status, at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
    .bind(c.client, b.id, message, voice, JSON.stringify({ card: r.given, shown: r.shown }), c.now).run();
}

export interface Proposal {
  id: number;
  blocker_id: number;
  message_id: number;
  heard: string | null;
  values: { slot_id: string; title: string; text: string }[]; // spoken lines, per video
  card: { given: Record<string, string>; shown: { label: string; text: string }[] } | null; // or the account's closing card: what the member gave
  status: "pending" | "applied" | "dismissed";
}

function parsed(r: Omit<Proposal, "values" | "card"> & { value: string }): Proposal {
  const v = JSON.parse(r.value);
  return { ...r, values: Array.isArray(v) ? v : [], card: Array.isArray(v) ? null : { given: v.card, shown: v.shown } };
}

/** The proposals made from these messages of this client's. */
export async function proposalsOf(c: Ctx, messages: number[]): Promise<Map<number, Proposal>> {
  if (!messages.length) return new Map();
  const rows = (await c.env.DB.prepare(`SELECT id, blocker_id, message_id, heard, value, status FROM proposals WHERE client = ? AND message_id IN (${messages.map(() => "?").join(",")})`)
    .bind(c.client, ...messages).all<Omit<Proposal, "values"> & { value: string }>()).results;
  return new Map(rows.map((r) => [r.message_id, parsed(r)]));
}

/** One pending proposal of this client's, for the task it is about. */
export async function pending(c: Ctx, id: unknown): Promise<Proposal> {
  const n = Number(id);
  const r = Number.isInteger(n) ? await c.env.DB.prepare("SELECT id, blocker_id, message_id, heard, value, status FROM proposals WHERE id = ? AND client = ?").bind(n, c.client).first<Omit<Proposal, "values"> & { value: string }>() : null;
  if (!r) throw new HttpError(404, "proposal", "no such proposal");
  return parsed(r);
}

/** Mark a proposal done with: applied (it was confirmed) or dismissed. Once only. */
export async function close(c: Ctx, id: number, to: "applied" | "dismissed"): Promise<boolean> {
  const r = await c.env.DB.prepare("UPDATE proposals SET status = ? WHERE id = ? AND client = ? AND status = 'pending'").bind(to, id, c.client).run();
  return r.meta.changes > 0;
}
