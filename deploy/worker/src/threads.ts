// A conversation on every task (src/blockers.ts) and every video: the member, the operator (an
// admin) and Tachyon itself post there. A thread is its client's: its target is checked against
// the client before anything is read or written, so another client's task or video is a 404. A
// file sent with a message (a logo, a voice note) is checked by its bytes, kept under the client's
// own prefix in R2 and served only to that client's members and the operator.

import { blocker } from "./blockers.ts";
import { post, type Ctx } from "./db.ts";
import { HttpError } from "./http.ts";

export type Author = "member" | "operator" | "system";
export const BODY_MAX = 4000;
export const FILE_MAX = 10 * 1024 * 1024;
const SAME_MS = 10_000;   // a message sent again this soon is the same message
const TARGET = /^(task:\d{1,12}|video:[\w-]{1,64})$/;

export interface Message {
  id: number;
  target: string;
  author: Author;
  by: number | null;
  name: string | null; // who, for a person
  body: string;
  file_name: string | null;
  file_type: string | null;
  at: number;
}

const PHOTO_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1", "avif", "avis"]);

// what a file may be, by its first bytes, never its name: images and the voice-note formats phones record
const FILES: [string, string, (b: Uint8Array) => boolean][] = [
  ["png", "image/png", (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47],
  ["jpg", "image/jpeg", (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ["webp", "image/webp", (b) => ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP"],
  ["wav", "audio/wav", (b) => ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WAVE"],
  ["ogg", "audio/ogg", (b) => ascii(b, 0, 4) === "OggS"],
  ["m4a", "audio/mp4", (b) => ascii(b, 4, 8) === "ftyp" && !PHOTO_BRANDS.has(ascii(b, 8, 12))],   // phones record voice as M4A, isom, mp42 or 3gp: anything but a HEIC/AVIF photo
  ["webm", "audio/webm", (b) => b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3],
  ["mp3", "audio/mpeg", (b) => ascii(b, 0, 3) === "ID3" || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)],
];
function ascii(b: Uint8Array, from: number, to: number): string {
  return String.fromCharCode(...b.slice(from, to));
}

/** The target, checked to be this client's: "task:<id>" (a task of its) or "video:<slot>" (a video of its). */
export async function targetOf(c: Ctx, target: unknown): Promise<string> {
  if (typeof target !== "string" || !TARGET.test(target)) throw new HttpError(404, "thread", "no such thread");
  const [kind, id] = target.split(":") as [string, string];
  if (kind === "task") await blocker(c, Number(id));   // another client's task: 404
  else await post(c, id);   // another client's video: 404
  return target;
}

/** A thread's messages, oldest first. */
export async function messages(c: Ctx, target: string): Promise<Message[]> {
  return (await c.env.DB.prepare(
    "SELECT m.id, m.target, m.author, m.by, u.name, m.body, m.file_name, m.file_type, m.at FROM messages m LEFT JOIN users u ON u.id = m.by WHERE m.client = ? AND m.target = ? ORDER BY m.id",
  ).bind(c.client, target).all<Message>()).results;
}

/** A file sent with a message, checked; null when none was chosen. */
export async function fileOf(f: unknown): Promise<{ bytes: Uint8Array; ext: string; type: string; name: string } | { error: string } | null> {
  if (!f || typeof f === "string" || !(f as File).size) return null;
  if ((f as File).size > FILE_MAX) return { error: `The file is larger than ${FILE_MAX / 1024 / 1024} MB.` };
  const bytes = new Uint8Array(await (f as File).arrayBuffer());
  const t = FILES.find(([, , is]) => is(bytes));
  if (!t) return { error: "Send an image (PNG, JPEG, WebP) or a voice note (MP3, M4A, OGG, WebM, WAV)." };
  return { bytes, ext: t[0], type: t[1], name: ((f as File).name || `file.${t[0]}`).replace(/[^\w. -]/g, "_").slice(0, 80) };
}

/** Post a message on a thread of this client's (`target` already checked). Its id, and `fresh`:
    false when it was the same message sent again moments ago (a double click), written once. */
export async function say(c: Ctx & { env: { MEDIA?: R2Bucket } }, target: string, author: Author, body: string, file: { bytes: Uint8Array; ext: string; type: string; name: string } | null = null): Promise<{ id: number; fresh: boolean }> {
  const text = body.trim().slice(0, BODY_MAX);
  if (!text && !file) throw new HttpError(400, "body", "write something or attach a file");
  // a file is kept under its content's hash: the same file sent twice is one object, never an orphan
  let key: string | null = null;
  if (file) {
    if (!c.env.MEDIA) throw new HttpError(500, "media", "no file store");
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", file.bytes))].map((x) => x.toString(16).padStart(2, "0")).join("");
    key = `${c.client}/threads/${sha.slice(0, 32)}.${file.ext}`;
    await c.env.MEDIA.put(key, file.bytes, { httpMetadata: { contentType: file.type } });
  }
  // one statement: the same words and file from the same person on the same thread moments ago is a
  // double click, sent once, even when both requests arrive together
  const by = author === "system" ? null : c.by;
  const SAME = "SELECT id FROM messages WHERE client = ?1 AND target = ?2 AND author = ?3 AND by IS ?4 AND body = ?5 AND file_key IS ?6 AND at > ?10";
  const r = await c.env.DB.prepare(`INSERT INTO messages (client, target, author, by, body, file_key, file_name, file_type, at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 WHERE NOT EXISTS (${SAME})`)
    .bind(c.client, target, author, by, text, key, file?.name ?? null, file?.type ?? null, c.now, c.now - SAME_MS).run();
  if (r.meta.changes) return { id: r.meta.last_row_id, fresh: true };
  const same = await c.env.DB.prepare(`${SAME} ORDER BY id DESC LIMIT 1`).bind(c.client, target, author, by, text, key, null, null, null, c.now - SAME_MS).first<{ id: number }>();
  return { id: same?.id ?? 0, fresh: false };
}

/** Tachyon's own line on a thread: "Lines received", "Being made now", "Ready for your review".
    A line that can't be written never fails what it tells of: that is done already. */
export async function system(c: Ctx, target: string, body: string): Promise<void> {
  try {
    await c.env.DB.prepare("INSERT INTO messages (client, target, author, by, body, at) VALUES (?, ?, 'system', NULL, ?, ?)").bind(c.client, target, body, c.now).run();
  } catch (e) {
    console.error("thread line not written", target, e);
  }
}

/** A message's file, for this client's member or the operator only. */
export async function fileOfMessage(c: Ctx & { env: { MEDIA: R2Bucket } }, id: string): Promise<Response> {
  if (!/^\d{1,12}$/.test(id)) throw new HttpError(404, "file", "no such file");
  const m = await c.env.DB.prepare("SELECT file_key, file_type, file_name FROM messages WHERE id = ? AND client = ?").bind(Number(id), c.client).first<{ file_key: string | null; file_type: string | null; file_name: string | null }>();
  if (!m?.file_key || !m.file_key.startsWith(`${c.client}/threads/`)) throw new HttpError(404, "file", "no such file");
  const obj = await c.env.MEDIA.get(m.file_key);
  if (!obj) throw new HttpError(404, "file", "no such file");
  return new Response(obj.body, {
    headers: { "Content-Type": m.file_type ?? "application/octet-stream", "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=300",
      "Content-Disposition": `inline; filename="${(m.file_name ?? "file").replace(/"/g, "")}"` },
  });
}
