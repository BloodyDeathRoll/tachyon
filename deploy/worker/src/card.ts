// An account's closing card online: grants `closing_card`, the same record spine/brand.py reads on
// a PC (the shape is documented there). Its rules match brand.py's `missing`, its logo lives in R2
// under the client's own prefix and reaches a PC through `/api/brand/<client>/logo`, and saving a
// whole card resolves the member's account tasks it answers. A video may override the card's words
// (meta.json `closing_card`); the logo stays the account's.

import { blockers, LIVE_SQL, move, type Blocker } from "./blockers.ts";
import type { Ctx } from "./db.ts";
import { HttpError } from "./http.ts";
import { system } from "./threads.ts";

export type Json = Record<string, unknown>;
export const KINDS = ["link_in_bio", "website_url", "whatsapp", "other"] as const;
export const LOGO_MAX = 2 * 1024 * 1024;
const LOGO_TYPES: [string, string, (b: Uint8Array) => boolean][] = [   // what a logo may be, by its first bytes, never its name
  ["png", "image/png", (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47],
  ["jpg", "image/jpeg", (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ["webp", "image/webp", (b) => String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP"],
];
export const CARD_TASKS = new Set(["missing_closing_card", "missing_link_or_destination", "missing_brand_asset"]);
const OVERRIDE_KEYS = ["brand", "cta", "destination", "handle"] as const;

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function cardOf(grants: Json): Json | null {
  const c = grants.closing_card;
  return c && typeof c === "object" && !Array.isArray(c) ? (c as Json) : null;
}

/** What a card lacks before a video may end on it (spine/brand.py missing): empty, it is whole. */
export function lacks(card: Json | null): string[] {
  if (!card) return ["closing_card"];
  const out = (["brand", "cta"] as const).filter((k) => !text(card[k]));
  const d = (card.destination ?? {}) as Json;
  const value = text(d.value);
  const ok = d.kind === "link_in_bio"
    || (d.kind === "website_url" && /^https?:\/\/[^\s/]+\.[^\s/]+(\/\S*)?$/.test(value))
    || (d.kind === "whatsapp" && /^\d{8,15}$/.test(value.replace(/[\s+()-]/g, "")))
    || (d.kind === "other" && Boolean(value));
  return ok ? out : [...out, "destination"];
}

/** The card a video ends on: the account's, with the video's own override over its words. */
export function cardFor(grants: Json, meta: Json): Json | null {
  const base = cardOf(grants);
  const o = meta.closing_card;
  if (!base || !o || typeof o !== "object") return base;
  const over = Object.fromEntries(OVERRIDE_KEYS.filter((k) => k in (o as Json)).map((k) => [k, (o as Json)[k]]));
  return { ...base, ...over };
}

export interface Parsed {
  card: Json;
  errors: Record<string, string>; // field -> what to change
}

/** The card's words from a form (the account's, or a video's override: `words` only). */
export function parseCard(form: FormData, before: Json | null, words = false): Parsed {
  const f = (k: string) => text(form.get(k));
  const errors: Record<string, string> = {};
  const card: Json = words ? {} : { ...(before ?? {}) };
  delete card.made_by;   // saved by the member: theirs now, not the one Tachyon made for them
  for (const k of ["brand", "cta"] as const) {
    const v = f(k);
    if (!v) errors[k] = k === "brand" ? "Write the name exactly as it should appear." : "Write the call to action, word for word.";
    else if (v.length > 120) errors[k] = "Keep it under 120 characters.";
    card[k] = v;
  }
  const kind = f("kind");
  const value = f("value");
  if (!(KINDS as readonly string[]).includes(kind)) errors.kind = "Choose where the call to action leads.";
  else {
    card.destination = kind === "link_in_bio" ? { kind } : { kind, value };
    const bad = lacks({ brand: "x", cta: "x", destination: card.destination }).includes("destination");
    if (bad) errors.value = kind === "website_url" ? "Write the full address, starting with https://" : kind === "whatsapp" ? "Write the number with its country code, digits only." : "Say where it leads.";
  }
  const handle = f("handle").replace(/^@/, "");
  if (handle && !/^[A-Za-z0-9._]{1,30}$/.test(handle)) errors.handle = "An Instagram handle: letters, digits, dots and underscores.";
  if (handle) card.handle = `@${handle}`;
  else if (words) card.handle = "";   // a video's own card with no handle: none on it, not the account's
  else delete card.handle;
  if (!words) {
    const colors = f("colors_pref") === "none" ? "none" : f("colors").split(/[\s,]+/).filter(Boolean);
    if (Array.isArray(colors) && colors.some((c) => !/^#[0-9a-fA-F]{6}$/.test(c))) errors.colors = "Colours as #RRGGBB, separated by commas, or choose No preference.";
    card.colors = Array.isArray(colors) && !colors.length ? "none" : colors;
    const font = f("font_pref") === "none" ? "none" : f("font");
    if (typeof font === "string" && font.length > 60) errors.font = "Keep it under 60 characters.";
    card.font = font || "none";
    if (form.get("logo_remove") === "1") for (const k of LOGO_FIELDS) delete card[k];
  }
  return { card, errors };
}

/** A logo from the form, checked by its bytes and size; null when none was chosen. */
export async function logoOf(form: FormData): Promise<{ bytes: Uint8Array; ext: string; type: string } | { error: string } | null> {
  const file = form.get("logo");
  if (!file || typeof file === "string" || !(file as File).size) return null;
  if ((file as File).size > LOGO_MAX) return { error: "The logo is larger than 2 MB." };
  const bytes = new Uint8Array(await (file as File).arrayBuffer());
  const t = LOGO_TYPES.find(([, , is]) => is(bytes));
  return t ? { bytes, ext: t[0], type: t[1] } : { error: "The logo must be a PNG (transparent is best), a JPEG or a WebP." };
}

async function sha256(b: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const LOGO_FIELDS = ["logo", "logo_key", "logo_sha", "logo_type"];

/** Save the account's card (and its logo into R2), then resolve the member's account tasks it now
    answers. Only the card's key is written: the rest of the grants stay as they are now. A new logo
    goes under a key of its own, the old one is deleted only once the card names the new one.
    Neither a new file nor `removed`: the logo stays the one the card names when it is written, not
    the one the form was opened with, since a save from another tab may have changed it meanwhile.
    The videos those tasks held, now freed of them (src/requeue.ts makes the ones nothing else holds). */
export async function saveCard(c: Ctx & { env: { MEDIA: R2Bucket } }, card: Json, logo: { bytes: Uint8Array; ext: string; type: string } | null, removed = false): Promise<string[]> {
  if (logo) {
    const sha = await sha256(logo.bytes);
    const key = `${c.client}/brand/logo-${sha.slice(0, 16)}.${logo.ext}`;
    await c.env.MEDIA.put(key, logo.bytes, { httpMetadata: { contentType: logo.type } });
    Object.assign(card, { logo: `clients/${c.client}/assets/logo.${logo.ext}`, logo_key: key, logo_sha: sha, logo_type: logo.type });
  }
  const kept = !logo && !removed;
  const stored = (f: string) => `'${f}', json_extract(grants, '$.closing_card.${f}')`;
  const value = kept ? `json_patch(json(?), json_object(${LOGO_FIELDS.map(stored).join(", ")}))` : "json(?)";
  const read = () => c.env.DB.prepare("SELECT json_extract(grants, '$.closing_card') AS card FROM clients WHERE id = ?").bind(c.client);
  const [was, , is] = await c.env.DB.batch<{ card: string | null }>([   // one transaction: the logo it replaces is the one it read
    read(),
    c.env.DB.prepare(`UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', ${value}) WHERE id = ?`).bind(JSON.stringify(card), c.client),
    read(),
  ]);
  const cardIn = (r?: D1Result<{ card: string | null }>): Json => JSON.parse(r?.results[0]?.card || "{}");
  const old = text(cardIn(was).logo_key);
  const saved = cardIn(is);
  if (old && old !== text(saved.logo_key) && old.startsWith(`${c.client}/brand/`)) await c.env.MEDIA.delete(old);   // replaced or removed
  const done: string[] = [];
  if (lacks(saved).length) return done;
  for (const b of (await blockers(c)).filter((x) => x.assignee === "member" && CARD_TASKS.has(x.type))) {
    // a missing logo is answered by an upload, or by a card that names no logo any more
    if (b.type === "missing_brand_asset" && !logo && saved.logo) continue;
    done.push(...b.videos.filter((v) => v.resolved_at == null).map((v) => v.slot_id));
    await resolveAll(c, b, saved);
  }
  return done;
}

/** A card Tachyon made for an account that had none, from the account's own files (a PC, spine/brand.py
    draft_card): saved as the account's, marked made for it, and the tasks for a missing card resolve.
    Only where the account has written no card at all, checked in the write itself: a member's save
    landing meanwhile stands, and so does a card they began. The Worker trusts nothing of it but a name, a line and a destination it rebuilds. A logo
    task stays: no logo was given. The videos it freed. */
export async function draftCard(c: Ctx, given: Json): Promise<{ saved: boolean; freed: string[] }> {
  const line = (v: unknown) => (typeof v === "string" && v.trim() && v.trim().length <= 120 ? v.trim() : null);
  const d = given.destination && typeof given.destination === "object" ? (given.destination as Json) : {};
  const url = typeof d.value === "string" ? d.value.trim() : "";
  const destination = d.kind === "link_in_bio" ? { kind: "link_in_bio" } : d.kind === "website_url" && /^https:\/\/[^\s/$.?#][^\s]*$/i.test(url) && url.length <= 300 ? { kind: "website_url", value: url } : null;
  const brand = line(given.brand);
  const cta = line(given.cta);
  if (!brand || !cta || !destination) throw new HttpError(400, "card", "a made card is a name, a call to action and a link in bio or an https:// address");
  const card: Json = { brand, cta, destination, made_by: "tachyon" };
  // only where the account has written no card at all: not a name, not a line. One it began (a name,
  // no link) is the member's to finish, its task says what is left
  const none = "trim(COALESCE(json_extract(grants, '$.closing_card.brand'), '')) = '' AND trim(COALESCE(json_extract(grants, '$.closing_card.cta'), '')) = ''";
  const r = await c.env.DB.prepare(`UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id = ? AND ${none}`).bind(JSON.stringify(card), c.client).run();
  if (!r.meta.changes) return { saved: false, freed: [] };   // the account's own stands
  const freed: string[] = [];
  for (const b of (await blockers(c)).filter((x) => x.assignee === "member" && (x.type === "missing_closing_card" || x.type === "missing_link_or_destination"))) {
    freed.push(...b.videos.filter((v) => v.resolved_at == null).map((v) => v.slot_id));
    await resolveAll(c, b, card, "system");
  }
  return { saved: true, freed };
}

/** Every video of an account task resolved with the card, and the task with them. */
async function resolveAll(c: Ctx, b: Blocker, card: Json, actor: "member" | "system" = "member"): Promise<Blocker> {
  const value = JSON.stringify({ closing_card: { brand: card.brand, cta: card.cta, destination: card.destination } });
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE blocker_videos SET value = ?, resolved_at = ? WHERE blocker_id = ? AND client = ? AND resolved_at IS NULL").bind(value, c.now, b.id, c.client),
    c.env.DB.prepare("INSERT INTO blocker_events (blocker_id, client, at, by, actor, what, old, new, detail) VALUES (?, ?, ?, ?, ?, 'supplied', NULL, 'account', ?)").bind(b.id, c.client, c.now, c.by, actor, value),
  ]);
  const done = await move(c, b.id, "resolved", actor, { why: actor === "system" ? "Tachyon made the account's closing card from its own files" : "the account's closing card is whole" });
  await system(c, `task:${b.id}`, actor === "system" ? "We made your closing card from your brand files. Every video uses it; change it any time in Settings." : "Closing card saved. Every video uses it from now on.");   // after: a retry finds the task done and says nothing twice
  return done;
}

/** An account with no whole card has its task before its first video is planned (the Overview raises it). */
export async function ensureCardTask(c: Ctx, grants: Json): Promise<void> {
  const left = lacks(cardOf(grants));
  if (!left.length) return;
  const live = await c.env.DB.prepare("SELECT 1 FROM blockers WHERE client = ? AND type IN ('missing_closing_card', 'missing_link_or_destination') AND status IN ('open', 'submitted', 'validating', 'escalated') LIMIT 1").bind(c.client).first();
  if (live) return;   // already asked: a plain read of the Overview writes nothing
  const { raise } = await import("./blockers.ts");
  await raise(c, cardAsk(left), "system");
}

const ASKS = "'missing_closing_card', 'missing_link_or_destination'";   // the two tasks that ask for the card itself
const HELD_MAX = 90;   // videos in one raise (src/blockers.ts VIDEOS_MAX); the next look takes the rest

/** The task an account with no whole card gets: the card, or only where its call to action leads. */
function cardAsk(left: string[], type?: string): { type: string; scope: string; title: string; explanation: string } {
  return (type ?? (left.some((k) => k !== "destination") ? "missing_closing_card" : "missing_link_or_destination")) === "missing_closing_card"
    ? { type: "missing_closing_card", scope: "account", title: "Define your closing card", explanation: "Your videos end on a closing card: your name, your call to action and where it leads. This account has not defined one yet, so its videos wait for it." }
    : { type: "missing_link_or_destination", scope: "account", title: "Say where your call to action leads", explanation: "Your closing card has a call to action, and where it leads is not defined: the link in your bio, a website, a WhatsApp number or something else." };
}

/** An account with no whole card: its task holds every video of the account that is planned and
    not made. None can be made without the card (spine/validate.py), whenever it was planned, so a
    video from before the tasks existed waits on the member instead of reading "Failed", and saving
    the card makes it (src/requeue.ts makes what a task held). The cron asks every hour
    (src/cron.ts cardTasks): no page has to be opened, and the account's PC may be off. With the
    task there and no video left to add, nothing is written. The videos it added. */
export async function holdForCard(c: Ctx, grants: Json): Promise<string[]> {
  const left = lacks(cardOf(grants));
  if (!left.length) return [];
  const live = await c.env.DB.prepare(`SELECT type FROM blockers WHERE client = ? AND type IN (${ASKS}) AND status IN (${LIVE_SQL}) ORDER BY id LIMIT 1`).bind(c.client).first<{ type: string }>();
  const loose = (await c.env.DB.prepare(
    "SELECT p.slot_id FROM posts p WHERE p.client = ?1 AND p.state IN ('IDEA', 'BRIEFED', 'SCRIPTED')"   // not made yet (src/requeue.ts NOT_MADE)
    + ` AND NOT EXISTS (SELECT 1 FROM blocker_videos v JOIN blockers b ON b.id = v.blocker_id WHERE v.client = ?1 AND b.client = ?1 AND v.slot_id = p.slot_id AND v.resolved_at IS NULL AND b.type IN (${ASKS}) AND b.status IN (${LIVE_SQL}))`
    + ` ORDER BY p.slot_id LIMIT ${HELD_MAX}`,
  ).bind(c.client).all<{ slot_id: string }>()).results.map((r) => r.slot_id);
  if (live && !loose.length) return [];   // already asked, and it holds them all
  const { raise } = await import("./blockers.ts");
  await raise(c, { ...cardAsk(left, live?.type), videos: loose.map((slot_id) => ({ slot_id, segment: null, need: {} })) }, "system");   // the task that is open takes the videos
  return loose;
}

/** The account's logo from R2 for its own member or PC; another client's key is never read. */
export async function logoFile(env: { MEDIA: R2Bucket }, client: string, grants: Json): Promise<Response> {
  const key = text(cardOf(grants)?.logo_key);
  if (!key || !key.startsWith(`${client}/brand/`)) throw new HttpError(404, "logo", "no logo");
  const obj = await env.MEDIA.get(key);
  if (!obj) throw new HttpError(404, "logo", "no logo");
  return new Response(obj.body, { headers: { "Content-Type": obj.httpMetadata?.contentType ?? "application/octet-stream", "Cache-Control": "private, max-age=60", "X-Content-Type-Options": "nosniff" } });
}
