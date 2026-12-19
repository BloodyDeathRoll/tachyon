// The dashboard's page shell (spine/review/app.py, port): the sidebar with the client
// switcher and the nav, the CSS, the icons and the formatting helpers the pages share.
// Times: the rows carry UTC ISO stamps; a page renders them as <time datetime> with a UTC
// fallback text and one inline script formats them in the browser's zone (the Python used
// the machine's zone). The CSS, the page scripts, the font and the logo are app.py's own
// (ui.gen.ts and public/static, written by `python -m spine.review.export_ui`).

import type { Ctx, PostRow } from "../db.ts";
import { working, type JobRow, type PcDown } from "../jobs.ts";
import { HOST_SERVES, type UserRow } from "../members.ts";
import { CSS as LOCAL_CSS, DTP_JS, ICONS as LOCAL_ICONS, LOCK_JS, PV_JS, SEG_JS } from "./ui.gen.ts";

export type Json = Record<string, unknown>;

export interface ClientInfo {
  id: string;
  name: string;
  ig_user_id: string | null;
  page_id: string | null;
  ig_username: string | null;
  connected: boolean;
  token_expires: number | null;
  grants: Json;
  emergency_stop: number;
  publisher: string;
  status: string; // setup | learning | review | active (src/pages/setup.ts)
}

/** What every page handler gets: the client, its grants, the DB context for the user. */
export interface Page {
  env: { DB: D1Database; MEDIA: R2Bucket; TOKEN_SECRET: string; FLASH?: string; MCP?: boolean; GEMINI_API_KEY?: string }; // MCP: called by src/mcp.ts, which wants a refusal as the HttpError, not a page // FLASH: the note the last action left for this page (redirect, below)
  c: Ctx;
  user: UserRow;
  client: ClientInfo;
  nav: { id: string; name: string }[]; // the switcher: the user's clients only
  now: number;
  pc?: PcDown | null; // the PC that makes this client's videos is not answering (src/jobs.ts pcDown): every page says so
  about?: string; // the client the note is about, on a page that is no client's own (the admin's list after an approval)
}

export const CAPTION_LOCKED = new Set(["PUBLISHING", "PUBLISHED", "MEASURING", "ANALYZED", "MANUAL_HANDOFF"]);
export const NO_DELETE = CAPTION_LOCKED; // live, or maybe live
export const LIVE = new Set(["PUBLISHED", "MEASURING", "ANALYZED"]);
export const MOVABLE = new Set(["IDEA", "BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL", "NEEDS_INPUT", "APPROVED", "QUEUED", "PAUSED", "REJECTED"]);
export const ENGINES: Record<string, string> = { html: "Claude", remotion: "Remotion", templates: "Templates", random: "Random" };

// state -> [label, css class]
export const TAG: Record<string, [string, string]> = {
  NEEDS_APPROVAL: ["Needs approval", "need"],
  NEEDS_INPUT: ["QA failed", "need"], // QA failed twice: it can still be approved, edited or made again
  APPROVED: ["Scheduled", "sched"], QUEUED: ["Scheduled", "sched"], PUBLISHING: ["Scheduled", "sched"],
  PAUSED: ["Paused", "sched"], // still a scheduled video, held off Instagram
  PUBLISHED: ["Live", "live"], MEASURING: ["Live", "live"], ANALYZED: ["Live", "live"],
  REMOVED: ["Removed", "gone"], // taken down from Instagram: its own group, never drawn or counted as live
  MANUAL_HANDOFF: ["Post by hand", "need"], // publishing failed twice: post it in the app, then link it
  FAILED: ["Publish failed", "need"], // the first publish failed: Schedule it puts it on the next free slot
  BRIEFED: ["In production", "busy"], SCRIPTED: ["In production", "busy"],
  RENDERED: ["In production", "busy"], QA: ["In production", "busy"],
};
export const ORDER: Record<string, number> = { need: 0, busy: 1, sched: 2, live: 3, gone: 3 }; // gone sorts among the live ones, by date
/** The groups of a video that was published: on Instagram now (live) or taken down since (gone). */
export const POSTED = new Set(["live", "gone"]);

/** The tag for a row given the slot's newest job per kind (app.py read revise.json for this).
    A queued job counts as running: app.py wrote "running" the moment it forked. */
export function tagFor(row: PostRow, jobs: Record<string, JobRow> | undefined, files?: Set<string>, waiting?: Set<string>): [string, string] | null {
  const all = [jobs?.produce, jobs?.revise, jobs?.pc].filter((j): j is JobRow => Boolean(j)).sort((a, b) => b.id - a.id);
  const busy = all.find((j) => working(j));   // a job still making the video wins over a newer one that failed or was cancelled
  if (busy) return busy.kind === "produce" ? ["In production", "busy"] : ["Re-rendering", "busy"];
  // not made yet, held by a task of the member's (src/blockers.ts waitingSlots): theirs to supply, never a raw failure
  if (waiting?.has(row.slot_id) && PLANNED.has(row.state)) return [WAITING, "need"];
  const st = all[0];
  if (["REJECTED", "BRIEFED", "SCRIPTED", "NEEDS_APPROVAL"].includes(row.state) && st?.state === "failed") return ["Failed", "need"]; // red, with Re-run on its page; "need" keeps it in Needs approval
  // made, but its file is neither in R2 nor on a PC: nothing to look at or approve yet
  if (files && ["NEEDS_APPROVAL", "NEEDS_INPUT"].includes(row.state) && !row.r2_key && !files.has(row.slot_id)) return [NO_FILE, "busy"];
  return TAG[row.state] ?? null;
}

export const NO_FILE = "Waiting for the file";
export const WAITING = "Waiting on you";
const PLANNED = new Set(["IDEA", "BRIEFED", "SCRIPTED", "REJECTED"]);
/** Labels drawn red: something stopped and needs a look. */
export const FAIL_TAGS = new Set(["Failed", "QA failed", "Publish failed"]);

/** The slots whose video a PC (or a browser upload) holds: the media table. */
export async function fileSlots(db: D1Database, client: string): Promise<Set<string>> {
  const r = await db.prepare("SELECT DISTINCT slot_id FROM media WHERE client = ?").bind(client).all<{ slot_id: string }>();
  return new Set(r.results.map((x) => x.slot_id));
}

// ── formatting ────────────────────────────────────────────────────────────────

export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

export function parseJson(text: string | null | undefined): Json {
  try {
    const v: unknown = JSON.parse(text || "{}");
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};
  } catch {
    return {};
  }
}

/** An ISO stamp as unix ms; a naive one counts as UTC, as app.py's parse() did. */
export function parse(ts: string | null | undefined): number | null {
  if (!ts) return null;
  let s = ts.trim().replace(/([+-]\d\d)(\d\d)$/, "$1:$2");
  if (!/[zZ]$|[+-]\d\d:\d\d$/.test(s)) s += "Z";
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : ms;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const p2 = (n: number) => String(n).padStart(2, "0");

/** "Sat 1 Nov, 18:30 UTC" inside a <time> the browser reformats in its own zone. */
export function when(ts: string | null | undefined): string {
  const ms = parse(ts);
  if (ms === null) return "";
  const d = new Date(ms);
  return `<time datetime="${d.toISOString()}">${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} UTC</time>`;
}

/** A daily slot time ("06:30", UTC) the browser shows at today's local offset. */
export function whenTime(hm: string): string {
  return `<time datetime="${new Date().toISOString().slice(0, 10)}T${esc(hm)}:00Z" data-fmt="time">${esc(hm)} UTC</time>`;
}

export function ago(ts: string | null | undefined, now: number): string {
  const ms = parse(ts);
  if (ms === null) return "";
  const s = (now - ms) / 1000;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** Seconds as "1 h 05 min" or "12 min". */
export function dur(s: number): string {
  const m = Math.max(1, Math.round(s / 60));
  return m >= 60 ? `${Math.floor(m / 60)} h ${p2(m % 60)} min` : `${m} min`;
}

export function num(v: unknown): string {
  if (v === null || v === undefined) return "–";
  const n = Number(v);
  if (!Number.isFinite(n)) return "–";
  if (!Number.isInteger(n)) return n.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return n >= 10000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString("en-US");
}

/** ["W44", "03"] for 2026-w44-03; ["", slot] for anything else. */
export function slotNo(slot: string): [string, string] {
  const m = /^\d{4}-w(\d+)-(\d+)$/.exec(slot);
  return m ? [`W${Number(m[1])}`, p2(Number(m[2]))] : ["", slot];
}

export function titleOf(row: PostRow, meta: Json): string {
  return (typeof meta.title === "string" && meta.title) || (typeof row.pillar === "string" && row.pillar) || "Untitled video";
}

/** The publisher has it, or will on its next run (queued and due). */
export function publishing(row: PostRow, now: number): boolean {
  const due = row.state === "QUEUED" && (parse(row.scheduled_at) ?? Infinity) <= now;
  return row.state === "PUBLISHING" || due;
}

export function overdue(row: PostRow, now: number): boolean {
  return (parse(row.scheduled_at) ?? -Infinity) <= now;
}

export function path(client: string, slot?: string): string {
  return `/${encodeURIComponent(client)}${slot ? `/v/${encodeURIComponent(slot)}` : ""}`;
}

// ── icons (Lucide, inline) ────────────────────────────────────────────────────
// app.py's icons, plus the ones the admin and setup pages use
const ICONS: Record<string, string> = {
  ...LOCAL_ICONS,
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
  briefcase: '<path d="M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/><rect width="20" height="14" x="2" y="6" rx="2"/>',
  alert: '<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>',
};

export function icon(name: string, size = 18): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ""}</svg>`;
}

// ── page shell ────────────────────────────────────────────────────────────────
// app.py's CSS, then the phone layout of the sidebar and main (the Worker is opened on a phone;
// the local dashboard never was): below 900px only, so a desktop page is app.py's exactly
export const CSS = LOCAL_CSS + `
@media (max-width:900px){.shell{grid-template-columns:minmax(0,1fr)}main{min-width:0}aside{min-width:0;position:static;height:auto;flex-direction:row;flex-wrap:wrap;align-items:center;padding:12px 16px;gap:8px}
 .brand{padding:0 8px 0 0}.proj{flex:1 1 200px;min-width:0}.proj summary>span:not(.chev){min-width:0;overflow:hidden}.proj summary b,.proj summary small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}aside a.me{max-width:100%;min-width:0}.row{min-width:0;max-width:100%}.row>:not(.btn){min-width:0;max-width:100%}.row>.btn{white-space:nowrap}.seg{max-width:100%;overflow-x:auto;scrollbar-width:none}.seg::-webkit-scrollbar{display:none}.seg>:focus-visible{outline-offset:-3px}.seg>*{flex:none;white-space:nowrap}.proj summary{min-height:48px;padding:6px 12px}.foot{display:none}
 nav{flex-direction:row;overflow-x:auto;max-width:100%;flex:1 1 100%;padding:4px 0 0}nav a{padding:0 12px;white-space:nowrap;min-height:40px}
 main{padding:16px 16px 48px}.vpage{grid-template-columns:1fr}.player{position:static}.vpage .c3{grid-column:auto}
 .stats{grid-template-columns:repeat(2,1fr);row-gap:18px}.stat:nth-child(3){border-left:0;padding-left:0}
 .grid{grid-template-columns:repeat(2,1fr);gap:12px}.card{padding:20px 16px}h1{font-size:24px}.tiles{grid-template-columns:repeat(2,1fr)}}
.frame.mixing video{opacity:.2}.mixspin{position:absolute;inset:0;display:grid;place-items:center;pointer-events:none}
/* Members and Clients (the Figma screens "members screen" and "clients screen") */
.adm .card{padding:30px;border-radius:18px;border-color:#E5E7EB}@media (max-width:900px){.adm .card{padding:20px 16px}}.adm .card>h2+*{margin-top:16px}.adm .card>.hint{margin:16px 0 0}
.adm .tw{overflow-x:auto}.adm table.full{width:100%;border-collapse:collapse;font-size:14px}.adm table.full th,.adm table.full td{text-align:left;padding:14px 12px 14px 0;vertical-align:middle;border-bottom:1px solid #DEDEDE;white-space:nowrap}.adm table.full th{padding-top:8px;padding-bottom:8px;color:var(--ink3);font-weight:500;font-size:12.5px}.adm table.full :is(th,td):last-child{padding-right:0}.adm table.full .act{text-align:right}.adm table.full .muted{color:var(--ink3)}
.adm table.cli td{padding-top:16px;padding-bottom:16px}.adm table.cli td:first-child{font-weight:500}.adm table.cli th:nth-child(1){width:420px}.adm table.cli th:nth-child(2){width:300px}.adm table.cli th:nth-child(3){width:420px}.adm table.cli th:nth-child(5){width:300px}.adm table.cli th:nth-child(6){width:240px}.adm table.cli a.tag:hover{filter:brightness(.96)}
.adm table.mem th:nth-child(1){width:520px}.adm table.mem th:nth-child(2),.adm table.mem th:nth-child(3){width:260px}.adm table.mem th:nth-child(5){width:140px}
.adm .em{display:inline-block;padding:12px 16px;font-size:18px;line-height:22px;vertical-align:middle}.adm .em+.tag{margin-left:8px;vertical-align:middle}
.adm input[type=text],.adm input[type=email]{height:48px;padding:12px 16px;border:1px solid rgba(0,0,0,.1);border-radius:12px;box-shadow:0 0 2px rgba(0,0,0,.25);background:#fff;color:var(--ink);font:inherit;font-size:18px;line-height:22px;max-width:100%}.adm input::placeholder{color:rgba(17,17,17,.7)}.adm input.w567{width:567px}.adm input.w280{width:280px}.adm input[type=text]:focus,.adm input[type=email]:focus{outline:none;border-color:var(--ink)}
.adm .chk{font-size:14px;color:#4A4A4A}.adm .chk input{appearance:none;-webkit-appearance:none;margin:0;width:16px;height:16px;border:1.5px solid #9CA3AF;border-radius:4px;background:#fff;cursor:pointer}.adm .chk input:checked{background:#111 url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23fff' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E") no-repeat center;border-color:#111}.adm .chk input:focus-visible{outline:2px solid var(--lime);outline-offset:2px}
.adm form.btns{align-items:center;gap:12px}.adm form.btns .btn{height:40px;padding:0 16px;border-radius:10px;font-size:14.5px}
.adm .clis{display:inline-flex;align-items:center;gap:8px;vertical-align:middle}.adm td form{margin:0;display:inline-flex}
.adm .chip,.adm .rm{display:inline-flex;align-items:center;gap:8px;height:36px;padding:0 12px 0 14px;border:1px solid rgba(0,0,0,.1);border-radius:10px;background:#fff;box-shadow:0 0 2px rgba(0,0,0,.25);color:#111;font:inherit;font-size:14px}.adm .chip i{width:6px;height:6px;border-radius:50%;background:var(--blue)}.adm .chip button{all:unset;display:grid;place-items:center;cursor:pointer;border-radius:4px}.adm .chip button:focus-visible{outline:2px solid var(--lime)}.adm .rm{cursor:pointer}.adm .rm.red{color:#C62828;border-color:rgba(34,34,34,.1)}.adm .rm:hover,.adm .chip:hover{border-color:rgba(0,0,0,.25)}
.adm select.dd{appearance:none;-webkit-appearance:none;width:54px;height:36px;padding:0 12px 0 14px;border:0;border-radius:10px;background:#222;color:#fff;font:inherit;font-size:14px;cursor:pointer}.adm select.dd:hover{background:#2A2A2A}.adm select.dd:focus-visible{outline:2px solid var(--lime);outline-offset:2px}
/* a new client's setup (the Figma screens "new client · 1-4"; src/pages/setup.ts) */
/* "Needs you": the member's open tasks (src/pages/needs.ts) */
.needs{border-color:#F5D06B;background:#FFFCF2}.needs h2{display:flex;align-items:center;gap:8px;color:var(--ink)}.needs h2 svg{color:#B7791F}
.needs .nhead{margin:10px 0 0;font-size:18px;line-height:26px;font-weight:600}
.ntasks,.nvids,.nvlist,.nhist ul{list-style:none;margin:0;padding:0}.ntask{margin-top:20px;padding-top:20px;border-top:1px solid #F1E3B5}.ntask:first-child{border-top:0;padding-top:0}
.ntask h3{margin:0;font-size:16px;line-height:22px;font-weight:600}.ntask .row{align-items:flex-start}.ntask>p{margin:10px 0 0;color:var(--ink2);font-size:14.5px;line-height:22px}
.nvids{display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,150px));gap:12px;margin-top:14px}.nvids a{display:flex;flex-direction:column;gap:4px;font-size:13px}
.nvids img,.nvids .ph{width:100%;aspect-ratio:9/16;max-height:180px;object-fit:cover;border-radius:10px;background:#EFEFEF}.nvids .ph{display:grid;place-items:center;color:var(--ink3);font-weight:600}
.nvids b{font-weight:600;font-size:13.5px;line-height:18px}.nvids small{color:var(--ink3)}.nvids a:hover b{text-decoration:underline}
.nhist{margin-top:20px;font-size:14px}.nhist summary{cursor:pointer;color:var(--ink3);font-weight:500}.nhist li{margin-top:8px}
.needpage .needs>p{margin:12px 0 0;color:var(--ink2);font-size:15px;line-height:24px}.needpage .needs h2{margin-top:28px}
.nvideo{padding:16px 0;border-bottom:1px solid #F1E3B5}.nvideo:last-child{border-bottom:0}.nvideo .hint{margin:2px 0 0}
.nfacts{display:grid;gap:6px;margin-top:10px;font-size:14px}.nfacts p{margin:0;display:flex;gap:12px}.nfacts small{flex:none;width:120px;color:var(--ink3);font-size:13px}.nfacts mark{background:#FDE68A;border-radius:4px;padding:0 4px}
.ndone{display:inline-flex;align-items:center;gap:6px;color:#1B7F4B;font-size:13px;font-weight:600}.ngiven{margin:10px 0 0;padding:12px 14px;background:#fff;border-radius:10px;font-size:15px;line-height:24px}
.ncap{margin-top:10px;font-size:13.5px}.ncap summary{cursor:pointer;color:var(--ink3);font-weight:500}.ncap p{margin:8px 0 0;white-space:pre-line;color:var(--ink2);line-height:21px}
.nbox{margin-top:14px}.nreq{margin:0 0 8px;font-size:14px;font-weight:500}.nbox textarea{display:block;width:100%;min-height:110px;padding:12px 14px;border:1px solid #E5D7A8;border-radius:12px;background:#fff;font-size:16px;line-height:26px;resize:vertical}
.nbox textarea:focus{outline:none;border-color:var(--ink)}.nbox textarea[aria-invalid=true]{border-color:#E5484D}
.nmeter{display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;margin-top:8px;font-size:13px;color:var(--ink3)}.nmeter .wc{font-weight:600}.nmeter .wc.ok{color:#1B7F4B}.nmeter .wc.off{color:#B42318}
.nticks{display:flex;flex-wrap:wrap;gap:6px;list-style:none;margin:0;padding:0}.nticks li{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;background:#EFEFEF;color:var(--ink3)}.nticks li svg{opacity:.25}.nticks li.on{background:#DCFCE7;color:#166534}.nticks li.on svg{opacity:1}
.nerr{margin:10px 0 0;padding:10px 14px;list-style:none;background:#FDECEC;color:#B42318;border-radius:10px;font-size:14px;line-height:21px;font-weight:500}.nerr li+li{margin-top:4px}
.nact{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}.nact .btn,.nsug .btn{padding:8px 14px;font-size:13.5px;background:#fff;border:1px solid var(--rule)}
.note.warn{background:#FFF7E0;color:var(--ink)}.note.warn .lnk{font-weight:600;text-decoration:underline}.rgbox .note.warn{margin:0 0 4px}
.ndraft{margin:8px 0 0;font-size:12.5px;font-weight:600;color:#8A6D1A}.ndraft[hidden]{display:none}
.nsug{margin-top:12px;padding:14px;border:1px dashed #C9B26A;border-radius:12px;background:#fff}.nsugh{margin:0;font-size:12px;font-weight:600;color:#8A6D1A;text-transform:uppercase;letter-spacing:.04em}.nsugt{margin:6px 0 10px;font-size:15px;line-height:24px}
.nsubmit{display:flex;justify-content:flex-end;margin-top:20px}
/* the operator's queue (src/pages/ops.ts) */
.opsf{display:flex;flex-wrap:wrap;gap:8px}.opsf select.dd{width:auto;height:36px;padding:0 12px;border:0;border-radius:10px;background:#222;color:#fff;font-size:13.5px}
.adm table.full td small{display:block;color:var(--ink3);font-size:12px}.adm tr.esc td{background:#FFF7ED}.opsa summary{list-style:none;cursor:pointer}.opsa summary::-webkit-details-marker{display:none}
.opsa>div{display:flex;flex-direction:column;gap:6px;margin-top:6px}.opsa form{display:flex;gap:6px;align-items:center}.opsa input[type=text]{height:34px;padding:0 10px;border:1px solid #DEDEDE;border-radius:8px;font-size:13px}
.nhelp{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:16px}.nhelp .hint{margin:0}
/* a task's or a video's conversation (src/pages/thread.ts) */
.thread h2{display:flex;align-items:center;gap:8px}.tlist{list-style:none;margin:14px 0 0;padding:0;display:flex;flex-direction:column;gap:10px;max-height:420px;overflow:auto}
.tmsg{padding:10px 12px;border-radius:12px;background:var(--ground);font-size:14px}.tmsg.member{background:#F2FCE0}.tmsg.system{background:transparent;border:1px dashed var(--rule);color:var(--ink3)}
.tmeta{display:flex;justify-content:space-between;gap:8px}.tmeta b{font-size:13px}.tmeta small{color:var(--ink3);font-size:12px}.tmsg p{margin:4px 0 0;white-space:pre-line;line-height:21px}
.tmsg.tprop{border:1px solid #C9B26A;border-style:solid;background:#fff;color:var(--ink)}.tmsg.tprop.applied,.tmsg.tprop.dismissed{color:var(--ink3);border-color:var(--rule)}
.theard small,.tpvals b{display:block;font-size:12px;font-weight:600;color:var(--ink3)}.theard span{display:block}.tpvals{list-style:none;margin:8px 0 0;padding:0;display:grid;gap:8px}.tpvals p{margin:2px 0 0}.tpact{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.tmsg img{display:block;max-width:220px;max-height:220px;border-radius:8px;margin-top:8px}.tmsg audio{display:block;width:100%;margin-top:8px}
.tform{margin-top:14px}.tform textarea{display:block;width:100%;padding:10px 12px;border:1px solid #DEDEDE;border-radius:10px;font-size:14.5px;resize:vertical}.tform textarea:focus{outline:none;border-color:var(--ink)}
.trow{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:8px}.tfile{display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--ink2);font-size:14px;font-weight:500}.tfile span{color:var(--ink3);font-weight:400;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* Brand & closing card (src/pages/brand.ts) */
.cardf .cgrid{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:32px;align-items:start}@media (max-width:900px){.cardf .cgrid{grid-template-columns:1fr}}
.cardf .fl{display:flex;flex-direction:column;gap:6px;margin:0 0 18px;padding:0;border:0;font-size:14px;font-weight:500}.cardf legend{padding:0;margin-bottom:6px;font-weight:500}
.cardf input[type=text]{height:44px;padding:0 14px;border:1px solid #DEDEDE;border-radius:10px;background:#fff;font-size:15px;width:100%;max-width:520px}.cardf input[type=text]:focus{outline:none;border-color:var(--ink)}.cardf input[aria-invalid=true]{border-color:#E5484D}
.cardf small{color:var(--ink3);font-weight:400;font-size:12.5px}.cardf .ferr{margin:2px 0 0;color:#B42318;font-size:13px;font-weight:500}
.cardf .rads{display:flex;flex-wrap:wrap;gap:8px 18px}.cardf .rad,.cardf .chk{display:inline-flex;align-items:center;gap:6px;font-weight:400;cursor:pointer}.cardf .rad+input,.cardf .rads+input,.cardf .rads+.ferr+input{margin-top:8px}
.cardf .logonow{display:flex;align-items:center;gap:14px;margin-bottom:8px}.cardf .logonow img{height:48px;max-width:160px;object-fit:contain;background:repeating-conic-gradient(#eee 0 25%,#fff 0 50%) 0 0/12px 12px;border-radius:6px;padding:4px}
.cprev{display:grid;grid-template-columns:1fr 1fr;gap:10px}.cframe{aspect-ratio:9/16;border-radius:12px;display:grid;place-items:center;padding:12px;border:1px solid var(--rule)}.cframe.dark{background:#0B0C10;color:#fff}.cframe.light{background:#fff;color:#111}
.cin{display:flex;flex-direction:column;align-items:center;gap:8px;text-align:center;min-width:0}.clogo{max-width:70%;max-height:56px;object-fit:contain}.cname{font-size:13px;letter-spacing:.06em;text-transform:uppercase;word-break:break-word}
.ccta{font-size:11px;font-weight:600;padding:5px 10px;border-radius:999px;background:var(--lime);color:#111;word-break:break-word}.ccta:empty,.cname:empty{display:none}.chandle{font-size:10.5px;opacity:.7}
.tag.need.wait{background:#FEF3C7;color:#92400E}.tag.need.wait:before{display:block;background:#D97706}
.tag.need.fail{background:#FDECEC;color:#B42318}.tag.need.fail:before{display:block;background:#E5484D}   /* not "Needs approval" */
.banner.ok{background:var(--lime-bg);color:var(--lime-ink);margin-bottom:20px}.banner.ok span,.acctpage .banner span{flex:1;font-weight:400}.banner.ok b,.acctpage .banner b{display:block;font-weight:600}
.setup h1+.sub{margin-bottom:20px}.setup .card+.card,.setup .card+.btns,.setup .card+form{margin-top:20px}.setup .card>h2+*{margin-top:16px}
.steps{display:flex;flex-wrap:wrap;align-items:center;gap:12px;list-style:none;margin:0 0 20px;padding:0;font-size:14px;font-weight:500;color:#9CA3AF}.steps li{display:flex;align-items:center;gap:8px}.steps li+li:before{content:"";width:48px;height:1px;background:#DEDEDE;margin-right:4px}
.steps i{width:28px;height:28px;border-radius:50%;display:grid;place-items:center;font-style:normal;font-size:13px;border:1px solid #DEDEDE;background:#fff}.steps .done{color:var(--ink)}.steps .done i{background:var(--ink);border-color:var(--ink);color:#fff}.steps .now{color:var(--ink);font-weight:600}.steps .now i{background:var(--lime);border-color:var(--lime);color:var(--ink);font-weight:700}
.setup .cols{display:grid;grid-template-columns:minmax(0,1fr) 560px;gap:20px;align-items:start;margin:0}@media (max-width:1300px){.setup .cols{grid-template-columns:1fr}}
.setup .fl,.setup .q,.setup .drop{display:flex}.setup .fl{flex-direction:column;gap:6px;margin-top:16px;font-size:12.5px;font-weight:500}.setup input.w520{width:520px}.setup textarea{font-size:14.5px;line-height:22px;min-height:88px;border-color:#E8E8E8;border-radius:10px;padding:12px 14px}
.setup .addsrc{display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin-top:16px}.setup .addsrc input{flex:1 1 220px;min-width:0}.setup select.dd{width:auto;height:48px;padding:0 16px}.setup .addsrc .btn{height:48px}
.setup table.src{table-layout:fixed}.setup table.src td:first-child{font-weight:500}.setup table.src th:first-child{width:140px}.setup table.src th:nth-child(4){width:120px}.setup table.src td:nth-child(2){white-space:normal;word-break:break-all}.setup table.src td:nth-child(3){white-space:normal}
.setup .drop{position:relative;flex-direction:row;justify-content:center;align-items:center;gap:6px;margin-top:16px;padding:22px;border:1.5px dashed #D4D4D4;border-radius:10px;font-size:12.5px;color:var(--ink3);cursor:pointer}.setup .drop:hover{border-color:var(--ink3)}.setup .drop input{position:absolute;inset:0;opacity:0;cursor:pointer;width:100%;height:100%}
.setup .btns{align-items:center}.setup .btns .hint{margin:0}
.setup .conn,.setup .next,.setup .stages{list-style:none;margin:16px 0 0;padding:0}.setup .conn li,.setup .next li{display:flex;gap:10px;align-items:center;margin-top:12px;font-size:14px;line-height:22px}.setup .next li{align-items:flex-start}
.setup .conn b,.setup .conn small{display:block}.setup .conn small{color:var(--ink3);font-size:13px}.setup .cd,.setup .next i,.setup .stages>li>i{flex:none;width:22px;height:22px;border-radius:50%;display:grid;place-items:center;border:1px solid #DEDEDE;background:#fff;font-style:normal;font-size:12px;color:#9CA3AF}.setup .cd.ok{background:var(--ink);border-color:var(--ink);color:#fff}
.lbar{height:6px;background:var(--grey-bg);border-radius:6px;overflow:hidden}.lbar i{display:block;height:100%;background:var(--lime);border-radius:6px;transition:width .2s}
.setup .nowl{display:flex;align-items:center;gap:10px;margin:16px 0 0;font-size:14px}.setup .stages{margin-top:8px}
.setup .stages>li{display:flex;align-items:center;gap:14px;padding:14px 0;border-bottom:1px solid #DEDEDE;color:#9CA3AF}.setup .stages>li>i{width:24px;height:24px}.setup .stages span{flex:1;min-width:0}.setup .stages span b{display:block;font-weight:500;font-size:14px}.setup .stages small{font-size:13px}.setup .stages em{font-style:normal;font-size:13px;white-space:nowrap}
.setup .stages .done,.setup .stages .now{color:var(--ink3)}.setup .stages .done span b,.setup .stages .now span b{color:var(--ink)}.setup .stages .now span b{font-weight:600}.setup .stages .now em{color:var(--ink);font-weight:500}.setup .stages .done>i{background:var(--ink);border-color:var(--ink);color:#fff}.setup .stages .now>i{background:var(--lime);border-color:var(--lime);color:var(--ink)}
.setup .stages em.upok{margin:0;font-size:14px}.setup .stages .spin{width:12px;height:12px}
.setup .log{margin-top:16px;background:var(--ground);border-radius:12px;padding:14px 16px;font-size:12.5px;line-height:19px;color:var(--ink2);max-height:420px;overflow:auto}.setup .log p{margin:0 0 6px;display:flex;gap:12px}.setup .log p:first-child{color:var(--ink);font-weight:500}.setup .log time{color:#9CA3AF;font-weight:400;flex:none}
.setup .fhead{display:flex;flex-wrap:wrap;align-items:center;gap:20px}.setup .fhead>div:first-child{flex:1;min-width:240px}.setup .fhead .hint{margin:6px 0 0}.setup .fhead .btns{margin:0;flex-wrap:wrap}.setup .fhead .btn{height:40px;padding:0 16px;border-radius:10px;font-size:14.5px}
.setup .oneline{margin-top:24px;background:var(--ink);color:#fff;border-radius:12px;padding:20px 24px}.setup .oneline small{color:#A3A3A3;font-size:12.5px;font-weight:500}.setup .oneline p{margin:6px 0 0;font-size:20px;line-height:28px;font-weight:600}
.setup .sum{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin-top:16px}@media (max-width:1100px){.setup .sum{grid-template-columns:1fr}}.setup .tile{background:var(--ground);border-radius:12px;padding:22px 24px}.setup .tile b{font-size:15px;font-weight:600}.setup .tile .row a{font-size:13px;font-weight:500;color:var(--ink3)}
.setup .tile ul,.setup .doc ul{list-style:none;margin:0;padding:0}.setup .tile li,.setup .doc li{position:relative;padding-left:15px;margin-top:12px;font-size:14.5px;line-height:22px}.setup .tile li:before,.setup .doc li:before{content:"";position:absolute;left:0;top:9px;width:5px;height:5px;border-radius:50%;background:var(--lime)}
.setup .asv{font-weight:600;color:#1B7F4B}.setup .asv.bad{color:#B42318}.setup .q{flex-direction:row;align-items:center;gap:20px;margin-top:16px;font-size:14.5px;font-weight:500;color:var(--ink)}.setup .q span{flex:1}.setup .q input{width:min(640px,50%)}@media (max-width:900px){.setup .q{flex-direction:column;align-items:stretch}.setup .q input{width:100%}}
.setup .doc{display:grid;grid-template-columns:300px minmax(0,1040px);gap:48px;margin-top:24px;align-items:start}@media (max-width:1100px){.setup .doc{grid-template-columns:1fr;gap:20px}}.setup .toc{display:flex;flex-direction:column;gap:4px;position:sticky;top:20px}.setup .toc small{font-size:12.5px;font-weight:500;color:var(--ink3)}.setup .toc a{padding:9px 12px;border-radius:8px;font-size:14px;color:var(--ink2)}.setup .toc a:hover{background:#F3F3F3;color:var(--ink)}
.setup .cta{position:sticky;bottom:16px;z-index:5;display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:12px;margin-top:20px;padding:14px 20px;background:#fff;border:1px solid var(--rule);border-radius:16px;box-shadow:0 8px 28px rgba(0,0,0,.12)}.setup .cta .hint{flex:1;min-width:200px;margin:0}.setup .cta .btn{height:44px;padding:0 20px;border-radius:10px;font-size:14.5px;gap:8px}@media (max-width:700px){.setup .cta{max-width:calc(100vw - 32px);padding:12px}.setup .cta .hint{display:none}.setup .cta .btn{flex:1 1 auto;justify-content:center;padding:0 12px}}
.setup .oneline textarea{display:block;width:100%;margin-top:8px;min-height:0;background:#1E1E1E;border-color:#3A3A3A;color:#fff;font-size:18px;line-height:26px;font-weight:600;resize:none;overflow:hidden}
.setup .tile.ed li{display:flex;gap:6px;align-items:flex-start;padding-left:0;margin-top:8px}.setup .tile.ed li:before{display:none}.setup .tile.ed textarea{flex:1;min-width:0;min-height:0;background:#fff;padding:9px 12px;resize:none;overflow:hidden}.setup .tile.ed .btn{margin-top:12px;gap:6px}
.setup .xb{flex:none;width:32px;height:40px;border:0;border-radius:8px;background:none;color:var(--ink3);font-size:20px;line-height:1;cursor:pointer}.setup .xb:hover{background:#FDECEC;color:#C62828}.setup .xb:focus-visible{outline:2px solid var(--lime)}
.setup .led{display:flex;flex-direction:column;gap:20px;margin-top:20px}.setup .lsec{display:flex;flex-direction:column;gap:8px}.setup .lsec input{font-size:16px;font-weight:600}.setup .lsec textarea{resize:vertical;overflow:hidden}
.setup .qa{list-style:none;margin:16px 0 0;padding:0}.setup .qa li{display:flex;gap:20px;padding:12px 0;border-top:1px solid var(--rule);font-size:14.5px;line-height:22px}.setup .qa li:first-child{border-top:0}.setup .qa span{flex:1;color:var(--ink2)}.setup .qa b{flex:1;font-weight:600}@media (max-width:900px){.setup .qa li{flex-direction:column;gap:4px}}
.setup .doc h3{font-size:20px;line-height:26px;margin:32px 0 12px;scroll-margin-top:20px}.setup .doc h3:first-child{margin-top:0}.setup .doc p{margin:0 0 12px;font-size:15px;line-height:25px}.setup .doc p.src{margin:0 0 4px;font-size:13px;line-height:19px;color:var(--ink3);word-break:break-all}.setup .doc ul{margin-bottom:12px}.setup .doc li{font-size:15px;line-height:25px}.setup .doc li:before{top:10px}
.accts{list-style:none;margin:14px 0 0;padding:0}.accts li{display:flex;align-items:center;gap:12px;padding:12px 0;border-top:1px solid var(--rule)}.accts li:first-child{border-top:0}
.accts li>span{flex:1;min-width:0}.accts b,.accts small{display:block}.accts small{color:var(--ink3);font-size:13px}.accts small i{font-style:normal;font-weight:600}.accts small .ok{color:var(--lime-ink)}.accts small .bad{color:#B42318}.accts .btns{margin:0}.acctpage form{margin:0}.acctpage .card>.btns{margin-top:14px}
aside a.me{margin-top:auto;display:flex;align-items:center;gap:10px;padding:10px 12px;background:#222;border-radius:10px;color:#fff;font-weight:600;font-size:14px;min-width:0}aside a.me:hover,aside a.me.on{background:#2A2A2A}aside a.me span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}aside a.me .av{width:28px;height:28px;border-radius:50%;font-size:13px}
nav.ops{margin-top:auto;padding:0}nav.ops+a.me{margin-top:0}
@media (max-width:900px){aside a.me{margin-top:0}nav.ops{margin-top:0;flex:0 1 auto}}
.mixspin i{width:56px;height:56px;border:5px solid var(--lime);border-top-color:transparent;border-radius:50%;animation:spin .8s linear infinite}`;

// the times in the browser's zone in app.py's formats: when() "%a %-d %b, %H:%M", a slot time "%H:%M"
// the custom-time form's local value and the offset it posts back; the browser's zone in the `tz`
// cookie for the calendar's grid (one reload if it was laid out in another)
const TIME_JS = `(()=>{const p=n=>String(n).padStart(2,'0'),D=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'],M=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
for(const t of document.querySelectorAll('time[datetime]')){const d=new Date(t.dateTime),hm=p(d.getHours())+':'+p(d.getMinutes());t.textContent=t.dataset.fmt==='time'?hm:D[d.getDay()]+' '+d.getDate()+' '+M[d.getMonth()]+', '+hm;}
for(const i of document.querySelectorAll('input[type=datetime-local][data-utc]')){const d=new Date(i.dataset.utc);i.value=d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+'T'+p(d.getHours())+':'+p(d.getMinutes());}
for(const i of document.querySelectorAll('input[name=tz]'))i.value=new Date().getTimezoneOffset();
try{const z=Intl.DateTimeFormat().resolvedOptions().timeZone;if(z){document.cookie='tz='+encodeURIComponent(z)+';path=/;max-age=31536000;samesite=lax';const c=document.querySelector('[data-zone]');if(c&&c.dataset.zone!==z&&sessionStorage.tzr!==z){sessionStorage.tzr=z;location.reload();}}}catch(e){}})();`;

const NAV: [string, string, string, string][] = [["overview", "", "grid", "Overview"], ["calendar", "/calendar", "cal", "Calendar"], ["insights", "/insights", "chart", "Insights"], ["settings", "/settings", "sliders", "Settings"]];

export function display(client: ClientInfo): { name: string; handle: string | null; stop: boolean } {
  const g = client.grants;
  return {
    name: (typeof g.display_name === "string" && g.display_name) || client.name || client.id,
    handle: client.ig_username || (typeof g.ig_username === "string" ? g.ig_username : null),
    stop: Boolean(client.emergency_stop),
  };
}

/** app.py's avatar: the client's icon (GET /static/avatar/<id>.png answers its first letter when none was sent up). */
function avatar(id: string): string {
  return `<img class=av src='/static/avatar/${encodeURIComponent(id)}.png' alt=''>`;
}

/** The PC that makes the videos is not answering: said at the top of every page of the client, with
    what is left waiting, so a button that queues work never looks like it is working. */
export function pcBanner(p: Page): string {
  const d = p.pc;
  if (!d) return "";
  const back = d.seen === null ? "one signs in" : "it answers";
  const left = d.waiting === 0 ? `Nothing can be made until ${back}.`
    : d.waiting === 1 ? `1 job is waiting and starts by itself when ${back}.` : `${d.waiting} jobs are waiting and start by themselves when ${back}.`;
  // one span: the banner is a flex row, and the <time> would stand apart from its sentence
  if (d.seen === null) return `<div class='banner stop' role=alert><span>No PC holds ${esc(display(p.client).name)}'s files, so nothing is being made. ${left}</span></div>`;
  const seen = new Date(d.seen).toISOString();
  return `<div class='banner stop' role=alert><span>The PC that makes the videos (${esc(d.name)}) is not answering: last heard from ${ago(seen, p.now)}, ${when(seen)}. Check that it is on and online. ${left}</span></div>`;
}

export function shell(p: Page, active: string, body: string, title: string, refresh: number | null = null): Response {
  const d = display(p.client);
  const base = path(p.client.id);
  const others = p.nav.map((c) => `<li><a href='${path(c.id)}'>${avatar(c.id)}${esc(c.name)}</a></li>`).join("");
  // no client (the stand-in of admin.ts noClient): the menu stays, and every item leads to /app's empty state
  const nav = NAV.map(([key, href, ic, label]) => `<a href='${p.client.id ? base + href : "/app"}' class='${key === active ? "on" : ""}'>${icon(ic)}${label}</a>`).join("");
  // every account's tasks, admins only: not a page of the account above, so it sits at the bottom, over the signed-in user (#176)
  const ops = p.user.admin ? `<nav class=ops><a href='/admin/needs' class='${active === "ops" ? "on" : ""}'>${icon("alert")}Operator queue</a></nav>` : "";
  // the signed-in user at the bottom (the Figma): their Google picture, else their first letter
  const me = p.user.picture ? `<img class=av src='${esc(p.user.picture)}' alt='' referrerpolicy=no-referrer>` : `<span class=av>${esc((p.user.name?.trim() || p.user.email).slice(0, 1).toUpperCase())}</span>`;
  const html = `<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>
<link rel=manifest href=/manifest.webmanifest>
<meta name=theme-color content='#111'>
${refresh ? `<meta http-equiv=refresh content=${refresh}>` : ""}<title>${esc(title)} · ${esc(d.name)} · Tachyon</title><link rel=icon href='/static/icon.svg'><style>${CSS}</style>
<div class=shell><aside><a class=brand href='/app'><img src='/static/logo.svg' alt='Tachyon'></a>
<details class=proj><summary>${avatar(p.client.id)}<span><b>${esc(d.name)}</b>${d.handle ? `<small>@${esc(d.handle)}</small>` : ""}</span><span class=chev>${icon("chev", 16)}</span></summary><ul>${others}</ul></details>
<nav>${nav}</nav>${ops}<a class='me${active === "account" ? " on" : ""}' href='/account' title='Your account'>${me}<span>${esc(p.user.name?.trim() || p.user.email.split("@")[0]!)}</span></a></aside><main>${pcBanner(p)}${flashBanner(p)}${body}</main></div>
<div class=pvm id=pvm hidden><div class=pvbox><video controls playsinline></video><div class=pvbar><a class='btn sec small' id=pvopen href='#'>Open the video page</a><button class='btn dark small' id=pvx>Close</button></div></div></div>
<script>${TIME_JS}${PV_JS}${SEG_JS}${LOCK_JS}${DTP_JS}</script></html>`;
  return page(html, 200);
}

export function page(html: string, status: number): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; img-src 'self' https: data:; media-src 'self' https://*.fbcdn.net; style-src 'unsafe-inline'; font-src 'self'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
    },
  });
}

/** The banners at a page's top: emergency stop, an Instagram connection missing or about to lapse.
    No title and no client line: the side menu marks both. */
export function header(p: Page): string {
  let banners = display(p.client).stop ? "<div class='banner stop'>Emergency stop is on. Nothing publishes until it is turned off in Settings.</div>" : "";
  const connect = `<a href='/connect/${encodeURIComponent(p.client.id)}'>Connect Instagram</a>`;
  if (!p.client.connected) banners += `<div class=banner>Not connected to Instagram: nothing publishes. ${connect}.</div>`;
  else if (p.client.token_expires && p.client.token_expires - p.now <= 14 * 24 * 3600_000) {
    banners += `<div class=banner>Meta data access ends ${when(new Date(p.client.token_expires).toISOString())}. ${connect} again before then.</div>`;
  }
  return banners;
}

/** A small page for a refused action: the message and a way back (app.py sent text/plain). */
export function errorPage(status: number, message: string, back: string): Response {
  return page(
    `<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>Tachyon</title><style>${CSS}</style>
<main style='max-width:40rem;margin:3rem auto'><section class=card><h2>${status >= 500 ? "Something broke" : "Not done"}</h2><p>${esc(message)}</p><a class='btn sec' href='${esc(back)}'>${icon("back", 16)}Back</a></section></main></html>`,
    status,
  );
}

/** `flash`: a note for the page the browser lands on (FLASH, below): a cookie that page shows
    once and clears (src/pages/index.ts). */
export function redirect(to: string, flash?: string): Response {
  const res = new Response(null, { status: 303, headers: { Location: to } });
  if (flash) res.headers.append("Set-Cookie", `flash=${flash}; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Lax`);
  return res;
}

/** What an action says once it is done, at the top of the page that follows it. */
const FLASH: Record<string, [string, string, boolean]> = {
  approved: ["Saved and approved", "Your data was updated. You can view it under Settings.", true],
  saved: ["Saved", "Your data was updated. You can view it under Settings.", true],
  draft: ["Saved", "Your changes are kept. Nothing is approved yet: choose Save and approve all when the file is right.", false],
  same: ["Nothing to save", "You did not change anything.", false],
  lines: ["Lines saved", "They are in the video's plan now.", false],
};

function flashBanner(p: Page): string {
  const key = p.env.FLASH ?? "";
  if (!Object.hasOwn(FLASH, key)) return ""; // the cookie is the browser's to set: "constructor" is no note
  const f = FLASH[key]!;
  const about = p.about ?? p.client.id;
  const settings = f[2] && about ? `<a class='btn sec small' href='${path(about)}/settings'>Open Settings</a>` : "";
  return `<div class='banner ok' role=status><span><b>${f[0]}</b>${f[1]}</span>${settings}</div>`;
}

/** A job's result column: the text of a failure, or the JSON a done job reported. */
export function jobResult(j: JobRow): string {
  try {
    const v: unknown = JSON.parse(j.result ?? "null");
    return v == null ? "" : typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    return j.result ?? "";
  }
}

/** One line on a job where app.py read revise.json / formats.json: kind, state, host, when, the error. */
export function jobLine(j: JobRow, now: number): string {
  const at = ago(new Date(j.updated_at).toISOString(), now);
  const host = j.holder ? ` on ${esc(j.holder)}` : "";
  const what = ({ queued: "waiting for a PC with the files", running: `running${host}`, done: `done${host}`, failed: `failed${host}` } as Record<string, string>)[j.state] ?? esc(j.state);
  const err = j.state === "failed" ? ` — ${esc(jobResult(j).slice(0, 300))}` : "";
  return `${esc(j.kind)}: ${what}, ${at}${err}`;
}

/** The PCs registered for this client and when they last polled. */
export async function hostsLine(db: D1Database, client: string, now: number): Promise<string> {
  const rows = (await db.prepare(`SELECT name, last_seen FROM hosts WHERE clients LIKE ? AND ${HOST_SERVES} ORDER BY last_seen DESC`).bind(`%${JSON.stringify(client)}%`, client, client).all<{ name: string; last_seen: number }>()).results;
  if (!rows.length) return `No PC has registered with ${esc(client)}'s files yet.`;
  return "PCs: " + rows.map((h) => `${esc(h.name)} (seen ${ago(new Date(h.last_seen).toISOString(), now)})`).join(", ");
}

/** The newest ig_media snapshot of a slot: [metrics, collected_at]. */
export async function mediaLatest(c: Ctx, slot: string): Promise<[Json | null, string | null]> {
  const r = await c.env.DB.prepare("SELECT metrics, collected_at FROM metric_snapshots WHERE client = ? AND post_id = ? AND source = 'ig_media' ORDER BY collected_at DESC LIMIT 1")
    .bind(c.client, slot)
    .first<{ metrics: string; collected_at: string }>();
  return r ? [parseJson(r.metrics), r.collected_at] : [null, null];
}
