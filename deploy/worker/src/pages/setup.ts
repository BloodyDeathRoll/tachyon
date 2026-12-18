// A new client's setup (docs/PLAYBOOK.md, "Industry study"; the Figma screens "new client · 1-4"):
// the operator tells Tachyon about the business, a PC studies the industry (a `learn` job,
// spine/learn.py), the operator reads the industry file and approves it, and only then is the
// client active. `clients.status` walks setup -> learning -> review -> active; a client that is
// not active has this page in place of its overview, and no other page (src/pages/index.ts).
//
//   GET  /<client>/setup[?view=long]   the step the client is at; an active client: its file
//   GET  /<client>/setup/export        the whole of it as one file (the business, the summary, the industry file)
//   POST /<client>/setup               setup:    save | add | remove:<n> | start (any of them saves the fields,
//                                                a pasted link and a chosen file) | import (a finished
//                                                research file in place of the study: the PC's claude sorts
//                                                it into the industry file and asks about what it lacks)
//                                      learning: stop | retry
//                                      review:   approve | changes | again
//                                      review, active: save | draft (the answers as they are typed, sent by the
//                                                page itself: 204, nothing else is written)
//
// The files: industry.md (long) and industry-short.md (the one line, six sections of points,
// the open questions) are client_files rows the PC writes; a PC pulls them with the brand text.

import { HttpError } from "../http.ts";
import { insertJob, limitOf, pausedUntil, type JobRow } from "../jobs.ts";
import { roomFor } from "../quota.ts";
import { esc, icon, parseJson, path, redirect, shell, when, type Json, type Page } from "./shell.ts";

/** The stages of the study: key, name, what it is. spine/learn.py reports progress by key. */
export const STAGES: [string, string, string][] = [
  ["sources", "Read your sources", "The website, the documents and the pages you gave"],
  ["ecosystem", "Ecosystem", "How this kind of business makes money and who sells beside it"],
  ["calendar", "Buying cycle and calendar", "What makes people buy, and the dates the trade runs on"],
  ["rules", "Rules", "Claims the law and Instagram do not allow"],
  ["vocabulary", "Vocabulary", "The trade's words and the customers' words"],
  ["video", "Video practice", "The reels that win in this industry, and the ones that are worn out"],
  ["make", "What we can make", "Each winning format against the footage the client has"],
  ["file", "Write the file", "The industry file, in a short and a long version"],
];
const TYPES = ["Website", "Document", "Reviews", "Competitor", "Other"];
const MAX_SOURCES = 20;
const MAX_FILE = 25 * 1024 * 1024;
const RESEARCH = /\.(md|markdown|txt|pdf)$/i; // what the PC's claude reads as a research file
export const LONG = "industry.md";
export const SHORT = "industry-short.md";
const CHECK = "<svg width=14 height=14 viewBox='0 0 16 16' fill=none stroke=currentColor stroke-width=2 stroke-linecap=round stroke-linejoin=round aria-hidden=true><path d='M3.5 8.5l3 3 6-7'/></svg>";

interface Source {
  type: string;
  url?: string;
  note?: string;
  file?: string; // an uploaded file's name; `key` is its object in R2
  key?: string;
  size?: number;
  research?: boolean; // the finished research file of an import: the study is read from it, not from the web
}
export interface Intake {
  industry: string;
  summary: string;
  notes: string;
  sources: Source[];
  answers: Record<string, string>;
}

export async function intakeOf(p: Page): Promise<Intake> {
  const r = await p.env.DB.prepare("SELECT industry, summary, notes, sources, answers FROM client_intake WHERE client = ?").bind(p.client.id).first<Record<string, string>>();
  const list = (text: string | undefined): Source[] => {
    try {
      const v: unknown = JSON.parse(text ?? "[]");
      return Array.isArray(v) ? (v as Source[]) : [];
    } catch {
      return [];
    }
  };
  return { industry: r?.industry ?? "", summary: r?.summary ?? "", notes: r?.notes ?? "", sources: list(r?.sources), answers: parseJson(r?.answers) as Record<string, string> };
}

async function saveIntake(p: Page, i: Intake): Promise<void> {
  await p.env.DB.prepare(
    "INSERT INTO client_intake (client, industry, summary, notes, sources, answers, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(client) DO UPDATE SET industry = excluded.industry, summary = excluded.summary, notes = excluded.notes, sources = excluded.sources, answers = excluded.answers, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
  )
    .bind(p.client.id, i.industry, i.summary, i.notes, JSON.stringify(i.sources), JSON.stringify(i.answers), p.user.id, p.now)
    .run();
}

async function learnJob(p: Page): Promise<JobRow | null> {
  return p.env.DB.prepare("SELECT * FROM jobs WHERE client = ? AND kind = 'learn' ORDER BY id DESC LIMIT 1").bind(p.client.id).first<JobRow>();
}

export async function fileText(p: Page, name: string): Promise<{ text: string; updated_at: number } | null> {
  return p.env.DB.prepare("SELECT text, updated_at FROM client_files WHERE client = ? AND name = ?").bind(p.client.id, name).first<{ text: string; updated_at: number }>();
}

async function putFile(p: Page, name: string, text: string): Promise<void> {
  await p.env.DB.prepare(
    "INSERT INTO client_files (client, name, text, version, updated_by, updated_at) VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT(client, name) DO UPDATE SET text = excluded.text, version = client_files.version + 1, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
  )
    .bind(p.client.id, name, text, p.user.id, p.now)
    .run();
}

/** The job's payload: what the PC needs to study the industry. An uploaded file is its place
    in the list (GET /api/intake/<client>/<n>), never its R2 key. */
function payloadOf(i: Intake, changes?: string): string {
  const sources = i.sources.map((s, n) => (s.key ? { type: s.type, file: s.file, n } : { type: s.type, url: s.url, note: s.note }));
  const research = i.sources.findIndex((s) => s.research && s.key);
  return JSON.stringify({ industry: i.industry, summary: i.summary, notes: i.notes, sources, answers: i.answers, ...(research >= 0 ? { import: research } : {}), ...(changes ? { changes } : {}) });
}

async function enqueue(p: Page, i: Intake, from: string, changes?: string): Promise<void> {
  const r = await p.env.DB.prepare("UPDATE clients SET status = 'learning' WHERE id = ? AND status = ?").bind(p.client.id, from).run();
  if (r.meta.changes !== 1) throw new HttpError(409, "changed", "this client moved on; open the page again");
  await insertJob(p.env.DB, "learn", p.client.id, null, payloadOf(i, changes), p.user.id, p.now);
}

// ── the short file ────────────────────────────────────────────────────────────

interface Short {
  line: string;
  tiles: { title: string; points: string[] }[];
  questions: string[];
}

/** industry-short.md: the first paragraph is the one line; `## Title` then `- point`s; the
    section "Open questions" is the questions. */
export function parseShort(text: string): Short {
  const out: Short = { line: "", tiles: [], questions: [] };
  let cur: string[] | null = null;
  for (const raw of text.split("\n")) {
    const l = raw.trim();
    if (!l || l.startsWith("# ")) continue;
    if (l.startsWith("## ")) {
      const title = l.slice(3).trim();
      if (/^open questions$/i.test(title)) cur = out.questions;
      else {
        out.tiles.push({ title, points: [] });
        cur = out.tiles[out.tiles.length - 1]!.points;
      }
    } else if (/^[-*] /.test(l)) cur?.push(l.slice(2).trim());
    else if (!cur) out.line += (out.line ? " " : "") + l;
  }
  return out;
}

const slug = (s: string): string => s.toLowerCase().replace(/^\d+\s+/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const linked = (s: string): string => esc(s).replace(/https?:\/\/[^\s<]+[^\s<.,)]/g, (u) => `<a class=lnk href='${u}' target=_blank rel='noreferrer noopener'>${u}</a>`);

/** industry.md as the long view: `## ` sections with a contents list, paragraphs, `- ` points,
    `[n] source` lines. Everything else in the text is shown as it is, escaped. */
function longView(text: string): string {
  const toc: string[] = [];
  const body: string[] = [];
  let list = false;
  let para: string[] = [];
  const flush = () => {
    if (para.length) body.push(`<p>${linked(para.join(" "))}</p>`);
    para = [];
    if (list) body.push("</ul>");
    list = false;
  };
  for (const raw of text.split("\n")) {
    const l = raw.trim();
    if (!l) flush();
    else if (l.startsWith("## ")) {
      flush();
      const t = l.slice(3).trim();
      toc.push(`<a href='#s-${slug(t)}'>${esc(t)}</a>`);
      body.push(`<h3 id='s-${slug(t)}'>${esc(t)}</h3>`);
    } else if (l.startsWith("#")) {
      flush(); // the file's own title: the card has one
    } else if (/^[-*] /.test(l)) {
      if (para.length) flush();
      if (!list) body.push("<ul>");
      list = true;
      body.push(`<li>${linked(l.slice(2))}</li>`);
    } else if (/^\[\d+\]/.test(l)) {
      flush();
      body.push(`<p class=src>${linked(l)}</p>`);
    } else {
      if (list) flush();
      para.push(l);
    }
  }
  flush();
  return `<div class=doc><nav class=toc><small>Contents</small>${toc.join("")}</nav><article>${body.join("")}</article></div>`;
}

// ── the pages ─────────────────────────────────────────────────────────────────

function stepper(cur: number): string {
  const li = ["Business", "Learning", "Approve", "Active"].map((n, i) => `<li class='${i + 1 < cur ? "done" : i + 1 === cur ? "now" : ""}'><i>${i + 1 < cur ? CHECK : i + 1}</i>${n}</li>`);
  return `<ol class=steps>${li.join("")}</ol>`;
}

function head(p: Page, sub: string, step: number): string {
  return `<h1>New client · ${esc(p.client.name)}</h1><p class=sub>${sub}</p>${stepper(step)}`;
}

function formPage(p: Page, i: Intake): string {
  const base = `${path(p.client.id)}/setup`;
  const rows = i.sources.map((s, n) => `<tr><td>${esc(s.type)}</td><td>${s.url ? linked(s.url) : esc(s.file ?? "")}</td><td class=muted>${esc(s.note ?? (s.size ? `${Math.max(1, Math.round(s.size / 1024))} KB` : ""))}</td><td class=act><button class='rm red' name=action value='remove:${n}'>Remove</button></td></tr>`).join("");
  const table = rows ? `<div class=tw><table class='full src'><tr><th>Type</th><th>Source</th><th>What it is</th><th class=act></th></tr>${rows}</table></div>` : "";
  const dot = (ok: boolean) => `<i class='cd${ok ? " ok" : ""}'>${ok ? CHECK : ""}</i>`;
  const connect = `<a class=lnk href='/connect/${encodeURIComponent(p.client.id)}'>Connect</a>`;
  const ig = p.client.ig_username ? `@${esc(p.client.ig_username)}` : p.client.connected ? "Connected" : `Not connected. ${connect}`;
  const next = ["Tachyon reads your sources.", "It studies the industry: the players, the seasons, the rules, the words, the videos that work.", "You read the result and approve it.", "The client becomes active and the first week is planned."];
  return `${head(p, "Tell Tachyon about the business. It studies the industry before it makes any video.", 1)}
<form method=post action='${base}' enctype='multipart/form-data' class=cols><button name=action value=save hidden></button><div class=col>
<section class=card><h2>The business</h2><label class=fl>Industry<input type=text name=industry maxlength=120 class=w520 value='${esc(i.industry)}' placeholder='e.g. Specialty coffee roaster and café'></label>
<label class=fl>Summary<textarea name=summary rows=4 maxlength=2000 placeholder='What the business sells, to whom and how. Who is on camera.'>${esc(i.summary)}</textarea></label></section>
<section class=card><h2>Other sources</h2><p class=hint>Websites, documents and pages that are not on the Facebook Page, or only partly there.</p>${table}
<div class=addsrc><select name=type class=dd aria-label=Type>${TYPES.map((t) => `<option>${t}</option>`).join("")}</select><input type=text name=url placeholder='Paste a link' aria-label=Link><input type=text name=note maxlength=120 placeholder='What it is (optional)' aria-label='What it is'><button class='btn sec' name=action value=add>Add link</button></div>
<label class=drop>Drop a file here, or <span class=addnew>Choose a file</span><input type=file name=file onchange='this.form.submit()' aria-label='A file'></label></section>
<section class=card><h2>Anything else</h2><textarea name=notes rows=3 maxlength=4000 placeholder='Red lines, claims the business may not make, who the customers are, what the owner will film.'>${esc(i.notes)}</textarea></section>
<div class=btns><button class='btn pri' name=action value=start>Start learning</button><button class='btn sec' name=action value=save>Save for later</button><span class=hint>Learning takes a few minutes. Nothing is generated before you approve the result.</span></div></div>
<div class=side><section class=card><h2>Have the research already?</h2><p class=hint>Import a finished research file: a Tachyon export, or your own document (.md, .txt or .pdf). Your Claude reads it, sorts it into the industry file and asks you about anything it lacks. No web research is run.</p>
<label class=drop><span class=addnew>Choose the research file</span><b data-fn></b><input type=file name=research accept='.md,.markdown,.txt,.pdf' onchange='this.previousElementSibling.textContent=this.files[0]?" · "+this.files[0].name:""' aria-label='The research file'></label>
<div class=btns style='margin-top:16px'><button class='btn sec' name=action value=import>${icon("upload", 16)}Import</button></div></section>
<section class=card><h2>Already connected</h2><ul class=conn><li>${dot(Boolean(p.client.page_id))}<span><b>Facebook Page</b><small>${p.client.page_id ? "Connected" : `Not connected. ${connect}`}</small></span></li><li>${dot(p.client.connected)}<span><b>Instagram</b><small>${ig}</small></span></li></ul><p class=hint>Tachyon reads these by itself. Add only what they do not cover.</p></section>
<section class=card><h2>What happens next</h2><ol class=next>${next.map((t, n) => `<li><i>${n + 1}</i>${t}</li>`).join("")}</ol></section></div></form>`;
}

/** A running learn job's progress, as spine/learn.py sends it with each heartbeat. */
interface Progress {
  done: string[];
  notes: Record<string, string>;
  now: string;
  log: { t: number; text: string }[];
}

function progressOf(job: JobRow | null): Progress {
  const v = job?.state === "running" ? parseJson(job.result) : {};
  return {
    done: Array.isArray(v.done) ? v.done.map(String) : [],
    notes: v.notes && typeof v.notes === "object" ? (v.notes as Record<string, string>) : {},
    now: typeof v.now === "string" ? v.now : "",
    log: Array.isArray(v.log) ? (v.log as Json[]).filter((l) => typeof l.t === "number" && typeof l.text === "string").map((l) => ({ t: l.t as number, text: l.text as string })) : [],
  };
}

function learningPage(p: Page, i: Intake, job: JobRow | null): string {
  const base = `${path(p.client.id)}/setup`;
  const top = head(p, "Tachyon is studying the industry. You can leave this page; learning continues.", 2);
  if (!job || job.state === "failed" || job.state === "done") {
    // done with the client still learning cannot be (the done report moves it on); shown as a failure to retry
    let why = job?.result ?? "The job is gone.";
    try {
      const v: unknown = JSON.parse(job?.result ?? "null");
      if (typeof v === "string") why = v;
    } catch {
      /* the text as it is */
    }
    // Claude's limit: no Try again before the reset, it would stop the same way (jobs.ts limitOf)
    const l = limitOf(job);
    const held = l && l.until > p.now ? `<div class=note><b>Paused: Claude&#39;s session limit is reached.</b> Claude said: ${esc(l.said)}. Try again comes back at ${when(new Date(l.until).toISOString())}.</div>` : "";
    return `${top}<section class='card errcard'><h2>Learning stopped</h2><pre class=errlog>${esc(why)}</pre>${held}<form method=post action='${base}' class=btns>${held ? "" : "<button class='btn pri' name=action value=retry>Try again</button>"}<button class='btn sec' name=action value=stop>Change the business info</button></form></section>`;
  }
  const pr = progressOf(job);
  const done = new Set(pr.done);
  const current = job.state === "running" ? STAGES.find(([k]) => !done.has(k))?.[0] : undefined;
  const stages = STAGES.map(([k, name, what]) => {
    const st = done.has(k) ? "done" : k === current ? "now" : "";
    const note = pr.notes[k] ?? "";
    const right = st === "done" ? `<em class=upok>${CHECK}Done${note ? ` · ${esc(note)}` : ""}</em>` : st === "now" ? `<em>${esc(note || "now")}</em>` : "<em>waiting</em>";
    return `<li class='${st}'><i>${st === "done" ? CHECK : st === "now" ? "<b class=spin></b>" : ""}</i><span><b>${name}</b><small>${what}</small></span>${right}</li>`;
  }).join("");
  const now = job.state === "queued" ? "Waiting for a PC that runs Tachyon to pick this up." : `Now: ${esc(pr.now || STAGES.find(([k]) => k === current)?.[1] || "finishing")}`;
  const log = pr.log.length
    ? pr.log.slice().reverse().map((l) => `<p><time datetime='${new Date(l.t).toISOString()}' data-fmt=time>${new Date(l.t).toISOString().slice(11, 16)}</time>${esc(l.text)}</p>`).join("")
    : "<p>Nothing yet.</p>";
  return `${top}<div class=cols><div class=col><section class=card><div class=row><h2>Learning the ${esc(i.industry || "client's")} industry</h2><span class=muted>${pr.done.length} of ${STAGES.length} done</span></div>
<div class=lbar><i style='width:${Math.round((pr.done.length / STAGES.length) * 100)}%'></i></div><p class=nowl><b class=spin></b>${now}</p><ul class=stages>${stages}</ul></section>
<form method=post action='${base}' class=btns><button class='btn sec' name=action value=stop>Stop learning</button><span class=hint>The file opens here when all ${STAGES.length} stages are done.</span></form></div>
<div class=side><section class=card><h2>Live</h2><div class=log>${log}</div></section></div></div>`;
}

// ── the file, edited by the client ────────────────────────────────────────────

const ANSWERS = "Answers from the operator";
const CORRECTED = "Corrected by the client";
const CORRECTED_NOTE = "The client read the summary of this file and corrected it. Where a section above disagrees with these points, these points win.";
const OWN_HEAD = new RegExp(`^## +(?=(?:${ANSWERS}|${CORRECTED})[ \\t]*$)`, "gm"); // a `## ` line that would read as one of the two
const DROPPED = "Removed or reworded by the client (do not use):";
const OWN = "Added by the client"; // the edit form's spare section, for a fact that fits no other

/** industry-short.md from its parts (parseShort's inverse). */
export function writeShort(s: Short): string {
  const tiles = s.tiles.filter((t) => t.points.length).map((t) => `## ${t.title}\n${t.points.map((x) => `- ${x}`).join("\n")}`);
  const qs = s.questions.length ? [`## Open questions\n${s.questions.map((q) => `- ${q}`).join("\n")}`] : [];
  return `${[s.line, ...tiles, ...qs].filter(Boolean).join("\n\n")}\n`;
}

interface Sec {
  title: string;
  body: string;
}

/** industry.md without the two sections this page writes (the client's corrections, the
    answers): what was learned, byte for byte; and the points the client struck so far. */
function learnedOf(text: string): { learned: string; corrected: boolean; dropped: string[] } {
  const keep: string[] = [];
  const dropped: string[] = [];
  let corrected = false;
  let skip = "";
  let inDropped = false;
  for (const raw of text.split("\n")) {
    if (raw.startsWith("## ")) {
      const t = raw.slice(3).trim();
      skip = t === ANSWERS || t === CORRECTED ? t : "";
      if (t === CORRECTED) corrected = true;
      inDropped = false;
    }
    if (!skip) keep.push(raw);
    else if (skip === CORRECTED) {
      const l = raw.trim();
      if (l === DROPPED) inDropped = true;
      else if (inDropped && /^[-*] /.test(l)) dropped.push(l.slice(2).trim());
    }
  }
  return { learned: keep.join("\n").trimEnd(), corrected, dropped };
}

/** The learned text in sections: what stands before the first `## `, then each section. */
function sectionsOf(learned: string): { pre: string; secs: Sec[] } {
  const parts = learned.split(/^## /m);
  const pre = (parts.shift() ?? "").trimEnd();
  return {
    pre,
    secs: parts.map((part) => {
      const nl = part.indexOf("\n");
      return { title: (nl < 0 ? part : part.slice(0, nl)).trim(), body: nl < 0 ? "" : part.slice(nl + 1).trim() };
    }),
  };
}

/** industry.md: the learned text, then the client's corrected summary (once they corrected
    anything), then their answers: a weekly plan reads this file, so an edit has to be in it. */
function joinLong(learned: string, s: Short, corrected: boolean, dropped: string[], answers: Record<string, string>): string {
  const out = [learned.trimEnd()];
  if (corrected) {
    const tiles = s.tiles.map((t) => `${t.title}:\n${t.points.map((x) => `- ${x}`).join("\n")}`);
    const gone = dropped.length ? [`${DROPPED}\n${dropped.map((x) => `- ${x}`).join("\n")}`] : [];
    out.push([`## ${CORRECTED}`, CORRECTED_NOTE, `In one line: ${s.line}`, ...tiles, ...gone].join("\n\n"));
  }
  const given = Object.entries(answers).filter(([, a]) => a);
  if (given.length) out.push(`## ${ANSWERS}\n\n${given.map(([q, a]) => `- ${q} ${a}`).join("\n")}`);
  return `${out.filter(Boolean).join("\n\n")}\n`;
}

// a list or heading marker in front is taken off (the file's own syntax); "-5% churn" and "#tag" are the client's words and stay
const oneLine = (v: unknown, max = 600): string => (typeof v === "string" ? v : "").replace(/\s+/g, " ").trim().replace(/^(?:(?:[-*]|#+)\s+)+/, "").slice(0, max).trim();
const lines = (v: unknown, max: number): string => (typeof v === "string" ? v : "").replace(/\r\n?/g, "\n").trim().slice(0, max);

/** What the file page's form holds, written to both files: the edited summary or the edited
    sections (`edit` = short | long), the answers. True when anything changed. */
async function applyFile(p: Page, form: FormData, i: Intake): Promise<boolean> {
  const [long, short] = await Promise.all([fileText(p, LONG), fileText(p, SHORT)]);
  if (!long) throw new HttpError(400, "file", "there is no industry file yet: learn again");
  const s0 = parseShort(short?.text ?? "");
  const s1: Short = { line: s0.line, tiles: s0.tiles.map((t) => ({ title: t.title, points: [...t.points] })), questions: [...s0.questions] };
  const edit = text(form, "edit", 8);
  if (edit === "short") {
    s1.line = oneLine(form.get("line")) || s0.line;
    s1.tiles = [];
    for (let k = 0; k < Math.min(Number(text(form, "tiles", 3)) || 0, 40); k++) {
      const title = oneLine(form.get(`t${k}`), 80);
      const points = [...new Set(form.getAll(`p${k}`).map((x) => oneLine(x)).filter(Boolean))].slice(0, 40);
      if (title && points.length) s1.tiles.push({ title, points });
    }
  }
  // the answers: one given before may be changed or emptied (its question is open again), an open question answered
  const before = JSON.stringify(i.answers);
  const was = form.getAll("ea");
  form.getAll("eq").forEach((q, n) => {
    if (typeof q !== "string" || !(q in i.answers)) return;
    const a = oneLine(was[n], 300);
    if (a) i.answers[q] = a;
    else {
      delete i.answers[q];
      if (!s1.questions.includes(q)) s1.questions.push(q);
    }
  });
  s0.questions.forEach((q, n) => {
    const v = form.get(`a${n}`);
    if (v === null) return; // a form without the box says nothing about it
    const a = oneLine(v, 300);
    if (a) i.answers[q] = a;
    else delete i.answers[q]; // emptied: an answer kept as it was typed (the draft action) is taken back
  });
  s1.questions = s1.questions.filter((q) => !i.answers[q]);
  // the long file: its sections as edited, else as they are
  const had = learnedOf(long.text);
  let learned = had.learned;
  if (edit === "long") {
    const secs: Sec[] = [];
    for (let k = 0; k < Math.min(Number(text(form, "secs", 3)) || 0, 80); k++) {
      const title = lines(form.get(`lt${k}`), 120).replace(/\n+/g, " ").replace(/^#+\s*/, ""); // its spacing kept: "1  Ecosystem" is the learned form
      // the two sections this page writes are not the client's to write: a heading by that name inside a body is kept as text, one level down
      const body = lines(form.get(`lb${k}`), 40000).replace(OWN_HEAD, "### ");
      if (title === ANSWERS || title === CORRECTED) throw new HttpError(400, "file", `"${title}" is a section Tachyon writes: give yours another name`);
      if (title && body) secs.push({ title, body });
    }
    if (!secs.length) throw new HttpError(400, "file", "the file needs at least one section");
    // sections sent back as they were leave the text as it was, whatever its spacing: nothing changed
    const cur = sectionsOf(had.learned);
    const same = secs.length === cur.secs.length && secs.every((x, k) => x.title === cur.secs[k]!.title && x.body === lines(cur.secs[k]!.body, 40000));
    if (!same) learned = [cur.pre, ...secs.map((x) => `## ${x.title}\n\n${x.body}`)].filter(Boolean).join("\n\n");
  }
  const sumChanged = s1.line !== s0.line || JSON.stringify(s1.tiles) !== JSON.stringify(s0.tiles);
  const now = new Set(s1.tiles.flatMap((t) => t.points));
  const dropped = [...new Set([...had.dropped, ...s0.tiles.flatMap((t) => t.points)])].filter((x) => !now.has(x)); // struck before, or now
  const nextLong = joinLong(learned, s1, had.corrected || sumChanged, dropped, i.answers);
  const shortChanged = sumChanged || JSON.stringify(s1.questions) !== JSON.stringify(s0.questions);
  const longChanged = nextLong.trimEnd() !== long.text.trimEnd();
  const answersChanged = JSON.stringify(i.answers) !== before;
  if (answersChanged) await saveIntake(p, i);
  if (longChanged) await putFile(p, LONG, nextLong);
  if (shortChanged) await putFile(p, SHORT, writeShort(s1));
  return shortChanged || longChanged || answersChanged;
}

/** Edit mode's script: a fact's box grows with its text, × takes a fact out, Add puts an empty
    one in, and leaving with unsaved edits asks first. Without it the form still works: an
    emptied box is a removed fact, the last box of a section is the new one. */
const EDIT_JS = `(()=>{const S='.setup textarea[data-grow]',g=t=>{t.style.height='auto';t.style.height=t.scrollHeight+2+'px'};let dirty=false,sent=false;
document.querySelectorAll(S).forEach(g);
document.addEventListener('input',e=>{if(e.target.matches&&e.target.matches(S))g(e.target);if(e.target.form&&e.target.form.id==='fa'&&e.target.dataset.q===undefined)dirty=true});
document.addEventListener('click',e=>{const r=e.target.closest('[data-rm]'),a=e.target.closest('[data-add]');
if(r){const li=r.closest('li'),ul=li.parentNode;if(ul.children.length>1)li.remove();else li.querySelector('textarea').value='';dirty=true}
if(a){const ul=a.previousElementSibling,li=ul.lastElementChild.cloneNode(true),t=li.querySelector('textarea');t.value='';ul.append(li);g(t);t.focus()}});
document.getElementById('fa').addEventListener('submit',()=>{sent=true});
addEventListener('beforeunload',e=>{if(dirty&&!sent)e.preventDefault()})})();`;

/** The open questions' script: an answer is sent to the Worker as it is typed (the draft action), so
    Short, Long, Edit, another page or a closed tab lose nothing. A link waits for the save it would
    otherwise outrun (in the capture phase, and no further: the Short/Long switch leaves by itself
    after its own animation, shell.ts); a save that failed says so, tries again, and the browser asks
    before leaving. */
const ANSWER_JS = `(()=>{const I=()=>[...document.querySelectorAll('input[data-q]')],st=document.getElementById('asv');if(!I().length)return;
let t=0,dirty=false,pend=0,off=false,cur=Promise.resolve(true);
const say=(x,bad)=>{if(st){st.textContent=x;st.classList.toggle('bad',!!bad)}};
const send=()=>{pend++;clearTimeout(t);return cur=cur.then(async()=>{let ok=true;
if(dirty&&!off){dirty=false;const f=new FormData();f.append('action','draft');I().forEach(x=>{f.append('dq',x.dataset.q);f.append('da',x.value)});
try{ok=(await fetch(location.pathname,{method:'POST',body:f,keepalive:true,credentials:'same-origin'})).ok}catch(e){ok=false}
if(!ok){dirty=true;say('Not saved yet. Check your connection and stay on this page.',1);clearTimeout(t);t=setTimeout(send,5000)}else if(!dirty)say('Saved')}
pend--;return ok})};
document.addEventListener('input',e=>{if(!e.target.dataset||e.target.dataset.q===undefined)return;dirty=true;say('Saving…');clearTimeout(t);t=setTimeout(send,700)});
document.addEventListener('click',e=>{const a=e.target.closest&&e.target.closest('a[href]');
if(!a||off||!(dirty||pend)||a.hasAttribute('download')||a.target==='_blank'||e.metaKey||e.ctrlKey||e.shiftKey||e.button)return;
e.preventDefault();e.stopPropagation();send().then(ok=>{if(ok)location.href=a.href})},true);
addEventListener('pagehide',()=>{if(dirty)send()});
document.addEventListener('visibilitychange',()=>{if(document.hidden&&dirty)send()});
document.getElementById('fa').addEventListener('submit',()=>{off=true;clearTimeout(t)});
addEventListener('beforeunload',e=>{if((dirty||pend)&&!off)e.preventDefault()})})();`;

async function filePage(p: Page, i: Intake, view: string, edit: boolean): Promise<string> {
  const base = `${path(p.client.id)}/setup`;
  const [long, short] = await Promise.all([fileText(p, LONG), fileText(p, SHORT)]);
  const review = p.client.status === "review";
  const top = review ? head(p, "This is what Tachyon learned. Edit what is wrong or missing, then save and approve: the client becomes active.", 3) : `<h1>Industry file</h1><p class=sub>What Tachyon learned about ${esc(p.client.name)}'s industry. Every plan reads it.</p>`;
  if (!long) return `${top}<section class=card><h2>No industry file yet</h2>${review ? `<form method=post action='${base}' class=btns><button class='btn pri' name=action value=again>Learn again</button></form>` : ""}</section>`;
  const s = parseShort(short?.text ?? "");
  const here = view === "long" ? `${base}?view=long` : base;
  const sources = new Set(long.text.split("\n").map((l) => /^\[(\d+)\]/.exec(l.trim())?.[1]).filter(Boolean)).size;
  const seg = edit
    ? "<span class='tag need'>Editing</span>"
    : `<div class='seg sm'><a href='${base}'${view === "long" ? "" : " class=on"}>Short</a><a href='${base}?view=long'${view === "long" ? " class=on" : ""}>Long</a></div>`;
  const exp = edit ? "" : `<a class='btn sec' href='${base}/export' download>${icon("download", 16)}Export</a>`;
  const redo = review && !edit
    ? `<div class=btns>${exp}<button class='btn sec' form=fa name=action value=again>Learn again</button><button type=button class='btn sec' onclick='document.getElementById("chg").showModal()'>Ask for changes</button></div>`
    : exp ? `<div class=btns>${exp}</div>` : "";
  const fact = (k: number, x: string) => `<li><textarea form=fa name=p${k} rows=1 dir=auto maxlength=600 data-grow placeholder='Add a fact' aria-label='Fact'>${esc(x)}</textarea><button type=button class=xb data-rm aria-label='Remove this fact' title='Remove this fact'>&times;</button></li>`;
  let body: string;
  if (edit && view === "long") {
    const { secs } = sectionsOf(learnedOf(long.text).learned);
    const box = (x: Sec, k: number) => `<div class=lsec><input type=text form=fa name=lt${k} maxlength=120 value='${esc(x.title)}' placeholder='New section: its title' aria-label='Section title'><textarea form=fa name=lb${k} dir=auto data-grow rows=${x.body ? 6 : 3} placeholder='What Tachyon should know. Leave empty to add nothing.' aria-label='Section text'>${esc(x.body)}</textarea></div>`;
    body = `<p class=hint>Change any section. Empty a section to remove it; the last box adds a new one. Lines like [1] https://… are the sources.</p><div class=led>${[...secs, { title: "", body: "" }].map(box).join("")}</div><input type=hidden form=fa name=secs value=${secs.length + 1}><input type=hidden form=fa name=edit value=long>`;
  } else if (edit) {
    const tiles = s.tiles.some((t) => t.title === OWN) ? s.tiles : [...s.tiles, { title: OWN, points: [] }];
    body = `<div class=oneline><small>In one line</small><textarea form=fa name=line rows=2 dir=auto maxlength=600 data-grow aria-label='In one line'>${esc(s.line)}</textarea></div>
<div class=sum>${tiles.map((t, k) => `<div class='tile ed'><div class=row><b>${esc(t.title === OWN && !t.points.length ? "Anything else" : t.title)}</b></div><input type=hidden form=fa name=t${k} value='${esc(t.title)}'><ul>${[...t.points, ""].map((x) => fact(k, x)).join("")}</ul><button type=button class='btn sec small' data-add>${icon("plus", 14)}Add a fact</button></div>`).join("")}</div><input type=hidden form=fa name=tiles value=${tiles.length}><input type=hidden form=fa name=edit value=short>`;
  } else if (view === "long") body = longView(long.text);
  else {
    // Read more: only for a section the long file has (the client's own section has none)
    const has = new Set(long.text.split("\n").filter((l) => l.startsWith("## ")).map((l) => slug(l.slice(3).trim())));
    body = `<div class=oneline><small>In one line</small><p>${esc(s.line)}</p></div><div class=sum>${s.tiles.map((t) => `<div class=tile><div class=row><b>${esc(t.title)}</b>${has.has(slug(t.title)) ? `<a href='${base}?view=long#s-${slug(t.title)}'>Read more</a>` : ""}</div><ul>${t.points.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>`).join("")}</div>`;
  }
  // the open questions: answered in review and while editing; read only otherwise
  const count = `${s.questions.length === 1 ? "One thing" : `${s.questions.length} things`} Tachyon could not find`;
  const qs = !s.questions.length
    ? ""
    : review || edit
      ? `<section class=card><h2>${count}</h2><p class=hint>Answer now, or ${review ? "approve and " : ""}answer later. Marked as assumed in the file until then. Your answers are saved as you type. <b id=asv class=asv role=status></b></p>${s.questions.map((q, n) => `<label class=q><span>${esc(q)}</span><input type=text form=fa name=a${n} data-q='${esc(q)}' dir=auto maxlength=300 value='${esc(i.answers[q] ?? "")}' placeholder='Your answer'></label>`).join("")}</section>`
      : `<section class=card><h2>${count}</h2><p class=hint>Marked as assumed in the file. Choose Edit to answer.</p><ul class=qa>${s.questions.map((q) => `<li><span>${esc(q)}</span></li>`).join("")}</ul></section>`;
  const given = Object.entries(i.answers).filter(([q, a]) => a && !s.questions.includes(q));
  const answers = !given.length
    ? ""
    : edit
      ? `<section class=card><h2>Your answers</h2><p class=hint>Change an answer, or empty it to take it back.</p>${given.map(([q, a]) => `<label class=q><span>${esc(q)}</span><input type=hidden form=fa name=eq value='${esc(q)}'><input type=text form=fa name=ea dir=auto maxlength=300 value='${esc(a)}'></label>`).join("")}</section>`
      : `<section class=card><h2>Your answers</h2><ul class=qa>${given.map(([q, a]) => `<li><span>${esc(q)}</span><b dir=auto>${esc(a)}</b></li>`).join("")}</ul></section>`;
  const dialog = review && !edit
    ? `<dialog class=dlg id=chg><form method=post action='${base}' class=rgbox><input type=hidden name=action value=changes><h2>Ask for changes</h2><label>What should Tachyon look at again?<textarea name=changes rows=5 required maxlength=2000 placeholder='e.g. The rules section misses alcohol advertising. Look at wine bars, not cafés.'></textarea></label><div class=btns><button class='btn pri'>Learn again with this</button><button type=button class='btn sec' onclick='this.closest("dialog").close()'>Cancel</button></div></form></dialog>`
    : "";
  // the buttons, at the foot of the page and always in sight
  const cancel = `<a class='btn sec' href='${here}'>Cancel</a>`;
  const editLink = `<a class='btn sec' href='${here}${view === "long" ? "&" : "?"}edit=1'>${icon("edit", 16)}Edit</a>`;
  const approve = "<button class='btn pri' form=fa name=action value=approve>Save and approve all</button>";
  const unsaved = `<span class=hint>${s.questions.length ? "Answers are saved as you type. Your other changes are saved when you choose." : "Nothing is saved until you choose."}</span>`;
  const bar = review
    ? edit
      ? `${unsaved}${cancel}<button class='btn sec' form=fa name=action value=save>Save, approve later</button>${approve}`
      : `<span class=hint>Right as it is? Approve. Something wrong or missing? Edit.</span>${cancel}${editLink}${approve}`
    : edit
      ? `${unsaved}${cancel}<button class='btn pri' form=fa name=action value=save>Save</button>`
      : `<span class=hint>Change, add or remove anything here at any time.</span>${editLink}`;
  // an imported study is read from its file, the first time and every time after: the page says so where Learn again is
  const from = review && i.sources.some((x) => x.research) ? " · read from your research file: Learn again and Ask for changes read it again, with no web research" : "";
  return `${top}<form id=fa method=post action='${here}'></form><section class=card><div class=fhead><div><h2>Industry file · ${esc(i.industry || p.client.name)}</h2><p class=hint>${sources} source${sources === 1 ? "" : "s"} · learned <time datetime='${new Date(long.updated_at).toISOString()}'>${new Date(long.updated_at).toISOString().slice(0, 16).replace("T", " ")}</time> · every line has a link and a date${from}</p></div>${seg}${redo}</div>${body}</section>${qs}${answers}${dialog}<div class=cta>${bar}</div>${edit ? `<script>${EDIT_JS}</script>` : ""}${(review || edit) && s.questions.length ? `<script>${ANSWER_JS}</script>` : ""}`;
}

/** Everything Tachyon holds about the client's industry, as one file: what the operator told it,
    the summary, the industry file with the client's corrections and answers. The same file is
    what Import takes (formPage), so a study made once moves to another PC or another client. */
export async function exportSetup(p: Page): Promise<Response> {
  const i = await intakeOf(p);
  const [long, short] = await Promise.all([fileText(p, LONG), fileText(p, SHORT)]);
  if (!long) throw new HttpError(404, "file", "there is no industry file to export yet");
  const s = parseShort(short?.text ?? "");
  const given = i.sources.map((x) => `- ${x.type}: ${x.url ?? x.file ?? ""}${x.note ? ` (${x.note})` : ""}`);
  const out = [
    `# ${p.client.name}: research file`,
    `Exported from Tachyon on ${new Date(p.now).toISOString().slice(0, 10)}. To use it for a client: New client, then Import under "Have the research already?". It carries the business's notes as they were typed: read them before the file goes to another client.`,
    ["## The business", [`Industry: ${i.industry}`, `Summary: ${i.summary}`, ...(i.notes ? [`Notes: ${i.notes}`] : []), ...(p.client.ig_username ? [`Instagram: @${p.client.ig_username}`] : []), ...(given.length ? ["Sources given:", ...given] : [])].join("\n")].join("\n\n"),
    ...(s.line ? [`## In one line\n\n${s.line}`] : []),
    ...(s.tiles.length ? [`## Summary\n\n${s.tiles.map((t) => `### ${t.title}\n${t.points.map((x) => `- ${x}`).join("\n")}`).join("\n\n")}`] : []),
    ...(s.questions.length ? [`## Questions still open\n\n${s.questions.map((q) => `- ${q}`).join("\n")}`] : []),
    "---",
    long.text.trim(),
  ];
  return new Response(`${out.join("\n\n")}\n`, {
    headers: { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": `attachment; filename="${p.client.id}-research.md"`, "Cache-Control": "no-store" },
  });
}

export async function renderSetup(p: Page, q: URLSearchParams): Promise<Response> {
  const i = await intakeOf(p);
  const st = p.client.status;
  const title = st === "active" ? "Industry file" : "New client";
  if (st === "learning") return shell(p, "setup", `<div class='adm setup'>${learningPage(p, i, await learnJob(p))}</div>`, title, 5);
  const body = st === "setup" ? formPage(p, i) : await filePage(p, i, q.get("view") === "long" ? "long" : "short", q.get("edit") === "1");
  return shell(p, "setup", `<div class='adm setup'>${body}</div>`, title);
}

// ── the forms ─────────────────────────────────────────────────────────────────

const text = (form: FormData, name: string, max: number): string => {
  const v = form.get(name);
  return typeof v === "string" ? v.trim().slice(0, max) : "";
};

/** The setup form: the fields, a pasted link, a chosen file, a removed row. */
async function applyForm(p: Page, form: FormData, i: Intake, action: string): Promise<void> {
  i.industry = text(form, "industry", 120);
  i.summary = text(form, "summary", 2000);
  i.notes = text(form, "notes", 4000);
  const type = TYPES.includes(text(form, "type", 20)) ? text(form, "type", 20) : "Other";
  const url = text(form, "url", 500);
  if (url) {
    let u: URL;
    try {
      u = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
    } catch {
      throw new HttpError(400, "url", `not a link: ${url}`);
    }
    if (!/^https?:$/.test(u.protocol) || !u.hostname.includes(".")) throw new HttpError(400, "url", `not a link: ${url}`);
    if (i.sources.length >= MAX_SOURCES) throw new HttpError(400, "sources", `at most ${MAX_SOURCES} sources`);
    i.sources.push({ type, url: u.href, note: text(form, "note", 120) });
  }
  const file = form.get("file") as unknown;
  if (file instanceof File && file.size > 0) {
    if (file.size > MAX_FILE) throw new HttpError(413, "size", "a file may be 25 MB at most");
    if (i.sources.length >= MAX_SOURCES) throw new HttpError(400, "sources", `at most ${MAX_SOURCES} sources`);
    if (!(await roomFor(p.env.MEDIA, file.size))) throw new HttpError(507, "storage", "the file store is full");
    const name = file.name.replace(/[^\w. -]+/g, "_").slice(-120) || "file";
    const key = `${p.client.id}/intake/${[...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
    await p.env.MEDIA.put(key, file.stream(), { httpMetadata: { contentType: file.type || "application/octet-stream" } });
    i.sources.push({ type: "Document", file: name, key, size: file.size });
  }
  const rm = /^remove:(\d{1,3})$/.exec(action);
  if (rm) {
    const [gone] = i.sources.splice(Number(rm[1]), 1);
    if (gone?.key) await p.env.MEDIA.delete(gone.key).catch(() => {}); // the daily sweep does not: intake/ is kept
  }
}

export async function setupPost(p: Page, req: Request): Promise<Response> {
  // an unreadable body is refused: read as an empty form it would save every field empty
  const form = await req.formData().catch(() => {
    throw new HttpError(400, "form", "the form did not arrive whole; send it again");
  });
  const action = text(form, "action", 20) || "save";
  const back = `${path(p.client.id)}/setup`;
  const st = p.client.status;
  const i = await intakeOf(p);
  if (st === "setup" && (["save", "add", "start"].includes(action) || action.startsWith("remove:"))) {
    await applyForm(p, form, i, action);
    await saveIntake(p, i);
    if (action === "start") {
      if (!i.industry || !i.summary) throw new HttpError(400, "business", "add the industry and a summary first");
      await enqueue(p, i, "setup");
    }
    return redirect(back);
  }
  if (st === "setup" && action === "import") {
    // every check before anything is stored or removed: a refused import leaves the intake and its files as they were
    const file = form.get("research") as unknown;
    if (!(file instanceof File) || file.size === 0) throw new HttpError(400, "file", "choose the research file first");
    if (!RESEARCH.test(file.name)) throw new HttpError(400, "file", "a research file is a .md, .txt or .pdf file");
    if (file.size > MAX_FILE) throw new HttpError(413, "size", "a file may be 25 MB at most");
    const had = new Set(i.sources.map((x) => x.key));
    // one research file: a new one takes the place of the last, so the last does not count against the limit (here or in applyForm)
    const old = i.sources.filter((x) => x.research);
    i.sources = i.sources.filter((x) => !x.research);
    try {
      await applyForm(p, form, i, action);
      if (i.sources.length >= MAX_SOURCES) throw new HttpError(400, "sources", `at most ${MAX_SOURCES} sources`);
      if (!(await roomFor(p.env.MEDIA, file.size))) throw new HttpError(507, "storage", "the file store is full");
      const name = file.name.replace(/[^\w. -]+/g, "_").slice(-120) || "research.md";
      const key = `${p.client.id}/intake/${[...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
      await p.env.MEDIA.put(key, file.stream(), { httpMetadata: { contentType: file.type || "application/octet-stream" } });
      i.sources.push({ type: "Research file", file: name, key, size: file.size, research: true });
      await saveIntake(p, i);
    } catch (e) {
      // refused part way: what this request stored (a document sent along, the file itself) is named by no intake, so it goes
      for (const x of i.sources) if (x.key && !had.has(x.key)) await p.env.MEDIA.delete(x.key).catch(() => {});
      throw e;
    }
    for (const x of old) if (x.key) await p.env.MEDIA.delete(x.key).catch(() => {}); // only once the intake no longer names it
    await enqueue(p, i, "setup");
    return redirect(back);
  }
  if (st === "learning" && action === "retry" && (await pausedUntil(p.env.DB, p.client.id, p.now))) return redirect(back);   // Claude's limit: it would stop the same way
  if (st === "learning" && (action === "stop" || action === "retry")) {
    // an open job is closed: its PC's report is refused (the lease is gone) and dropped
    await p.env.DB.prepare("UPDATE jobs SET state = 'failed', result = ?, until = NULL, updated_at = ? WHERE client = ? AND kind = 'learn' AND state IN ('queued', 'running')").bind(JSON.stringify("stopped"), p.now, p.client.id).run();
    if (action === "retry") await insertJob(p.env.DB, "learn", p.client.id, null, payloadOf(i), p.user.id, p.now);
    else await p.env.DB.prepare("UPDATE clients SET status = 'setup' WHERE id = ? AND status = 'learning'").bind(p.client.id).run();
    return redirect(back);
  }
  if ((st === "review" || st === "active") && action === "draft") {
    // the answers as they are typed (ANSWER_JS sends them): kept with the intake, so every view of the page
    // has them in its boxes; the files get them at the next Save. Only a question still open is taken.
    const open = new Set(parseShort((await fileText(p, SHORT))?.text ?? "").questions);
    const typed = form.getAll("da");
    let changed = false;
    form.getAll("dq").forEach((q, n) => {
      if (typeof q !== "string" || !open.has(q)) return;
      const a = oneLine(typed[n], 300);
      if (a && i.answers[q] !== a) {
        i.answers[q] = a;
        changed = true;
      } else if (!a && q in i.answers) {
        delete i.answers[q];
        changed = true;
      }
    });
    if (changed) await saveIntake(p, i);
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }
  if ((st === "review" || st === "active") && action === "save") {
    const changed = await applyFile(p, form, i);
    const view = new URL(req.url).searchParams.get("view") === "long" ? "?view=long" : "";
    return redirect(back + view, changed ? (st === "review" ? "draft" : "saved") : "same");
  }
  if (st === "review" && action === "approve") {
    await applyFile(p, form, i);
    await p.env.DB.prepare("UPDATE clients SET status = 'active' WHERE id = ? AND status = 'review'").bind(p.client.id).run();
    return redirect(p.user.admin ? `/admin/clients?active=${encodeURIComponent(p.client.id)}` : path(p.client.id), "approved");
  }
  if (st === "review" && action === "again") {
    // the answers typed so far go with the study, and stay in the boxes
    const qs = parseShort((await fileText(p, SHORT))?.text ?? "").questions;
    const given = qs.map((q, n) => [q, text(form, `a${n}`, 300)] as const).filter(([, a]) => a);
    for (const [q, a] of given) i.answers[q] = a;
    if (given.length) await saveIntake(p, i);
    await enqueue(p, i, "review");
    return redirect(back);
  }
  if (st === "review" && action === "changes") {
    const changes = text(form, "changes", 2000);
    if (!changes) throw new HttpError(400, "changes", "say what to look at again");
    await enqueue(p, i, "review", changes);
    return redirect(back);
  }
  throw new HttpError(400, "action", `not possible while the client is ${st === "review" ? "waiting for approval" : st}`);
}
