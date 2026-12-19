// The operator's queue: every account's open tasks in one list, the ones that need a person first
// (escalated: the member asked for help, or their tries kept not fitting; and the fixes that are
// ours), then by age. The operator answers in the task's conversation, closes a task with a
// reason, escalates it or hands it to the system, each move in the task's audit trail. Admins only.
// The numbers at the top say what to automate next.
//
//   GET  /admin/needs                    ?type=&status=&client=
//   POST /admin/needs/<client>/<id>      action = close {why} | escalate | assign {to}

import { ASSIGNEES, blocker, LIVE, move, STATUSES, TYPES } from "../blockers.ts";
import { HttpError } from "../http.ts";
import { requeue } from "../requeue.ts";
import { system } from "../threads.ts";
import { ago, esc, path, redirect, shell, type Page } from "./shell.ts";

interface Row {
  id: number;
  client: string;
  name: string;
  type: string;
  title: string;
  status: string;
  assignee: string;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
  videos: number;
}

const TYPE_LABEL: Record<string, string> = {
  missing_spoken_lines: "Spoken lines", missing_closing_card: "Closing card", missing_brand_asset: "Logo",
  missing_link_or_destination: "Where the CTA leads", approval_needed: "Approval", system_fix: "Ours to fix",
};

/** The numbers: tasks by type, median time to resolve, resolved by the member alone, made after an answer, saved before their time. */
async function metrics(p: Page): Promise<string> {
  const DB = p.env.DB;
  const byType = (await DB.prepare("SELECT type, count(*) AS n, sum(status IN ('open', 'submitted', 'validating', 'escalated')) AS live FROM blockers GROUP BY type ORDER BY n DESC").all<{ type: string; n: number; live: number }>()).results;
  const done = (await DB.prepare(
    "SELECT b.created_at, b.resolved_at, EXISTS (SELECT 1 FROM blocker_events e WHERE e.blocker_id = b.id AND e.actor = 'operator') AS touched FROM blockers b WHERE b.status = 'resolved' AND b.resolved_at IS NOT NULL",
  ).all<{ created_at: number; resolved_at: number; touched: number }>()).results;
  const times = done.map((d) => d.resolved_at - d.created_at).sort((a, b) => a - b);
  const median = times.length ? times[Math.floor((times.length - 1) / 2)]! : null;
  const alone = done.filter((d) => !d.touched).length;
  const made = (await DB.prepare("SELECT state, count(*) AS n FROM jobs WHERE kind = 'produce' AND payload LIKE '%\"from_brief\":true%' AND state IN ('done', 'failed') GROUP BY state").all<{ state: string; n: number }>()).results;
  const ok = made.find((m) => m.state === "done")?.n ?? 0;
  const all = made.reduce((s, m) => s + m.n, 0);
  const saved = (await DB.prepare(
    "SELECT v.resolved_at, p.scheduled_at FROM blocker_videos v JOIN posts p ON p.client = v.client AND p.slot_id = v.slot_id WHERE v.resolved_at IS NOT NULL AND p.scheduled_at IS NOT NULL",
  ).all<{ resolved_at: number; scheduled_at: string }>()).results;
  const inTime = saved.filter((s) => s.resolved_at < Date.parse(s.scheduled_at)).length;
  const hours = (ms: number) => (ms < 3600_000 ? `${Math.round(ms / 60_000)} min` : ms < 48 * 3600_000 ? `${Math.round(ms / 3600_000)} h` : `${Math.round(ms / 86400_000)} days`);
  const stat = (label: string, value: string, sub: string) => `<div class=stat><span>${label}</span><strong>${value}</strong><small>${sub}</small></div>`;
  return `<div class=stats>${[
    stat("Time to resolve", median === null ? "–" : hours(median), `median of ${done.length} resolved`),
    stat("Resolved by the member", done.length ? `${Math.round((alone / done.length) * 100)}%` : "–", `${alone} of ${done.length}, no operator step`),
    stat("Made after an answer", all ? `${Math.round((ok / all) * 100)}%` : "–", `${ok} of ${all} runs`),
    stat("Saved in time", String(inTime), `of ${saved.length} videos answered`),
  ].join("")}</div><p class=hint>${byType.map((t) => `${esc(TYPE_LABEL[t.type] ?? t.type)}: ${t.n} (${t.live} open)`).join(" · ") || "No tasks yet."}</p>`;
}

/** GET /admin/needs. */
export async function renderOps(p: Page, q: URLSearchParams): Promise<Response> {
  const type = q.get("type") ?? "";
  const status = q.get("status") ?? "live";
  const client = q.get("client") ?? "";
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (TYPES.has(type)) where.push("b.type = ?") && args.push(type);
  if (status === "live") where.push(`b.status IN (${LIVE.map(() => "?").join(", ")})`) && args.push(...LIVE);
  else if (STATUSES.has(status)) where.push("b.status = ?") && args.push(status);
  if (/^[\w-]{1,64}$/.test(client)) where.push("b.client = ?") && args.push(client);
  const rows = (await p.env.DB.prepare(
    `SELECT b.id, b.client, c.name, b.type, b.title, b.status, b.assignee, b.created_at, b.updated_at, b.resolved_at,
       (SELECT count(*) FROM blocker_videos v WHERE v.blocker_id = b.id AND v.resolved_at IS NULL) AS videos
     FROM blockers b JOIN clients c ON c.id = b.client ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY (b.status = 'escalated' OR b.assignee != 'member') DESC, b.created_at, b.id LIMIT 200`,
  ).bind(...args).all<Row>()).results;
  const clients = (await p.env.DB.prepare("SELECT id, name FROM clients ORDER BY name").all<{ id: string; name: string }>()).results;
  const sel = (name: string, cur: string, opts: [string, string][]) => `<select name=${name} class=dd onchange='this.form.submit()'>${opts.map(([v, l]) => `<option value='${esc(v)}'${v === cur ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
  const filters = `<form method=get class=opsf>${sel("status", status, [["live", "Open"], ["escalated", "Escalated"], ["resolved", "Resolved"], ["expired", "Expired"], ["all", "All"]])}`
    + sel("type", type, [["", "Every type"], ...[...TYPES].map((t): [string, string] => [t, TYPE_LABEL[t] ?? t])])
    + sel("client", client, [["", "Every account"], ...clients.map((c): [string, string] => [c.id, c.name])]) + "</form>";
  const live = new Set(LIVE);
  const actions = (r: Row) => {
    if (!live.has(r.status)) return "";
    const act = `/admin/needs/${encodeURIComponent(r.client)}/${r.id}`;
    return `<details class=opsa><summary class='btn sec small'>Act</summary><div>`
      + `<form method=post action='${act}'><input type=hidden name=action value=close><input type=text name=why placeholder='Why it is closed' required maxlength=300><button class='btn sec small'>Close</button></form>`
      + (r.status !== "escalated" ? `<form method=post action='${act}'><input type=hidden name=action value=escalate><button class='btn sec small'>Escalate</button></form>` : "")
      + `<form method=post action='${act}'><input type=hidden name=action value=assign><select name=to class=dd>${[...ASSIGNEES].map((a) => `<option${a === r.assignee ? " selected" : ""}>${a}</option>`).join("")}</select><button class='btn sec small'>Assign</button></form>`
      + "</div></details>";
  };
  const body = rows.map((r) => `<tr${r.status === "escalated" ? " class=esc" : ""}><td>${esc(r.name)}</td><td><a class=lnk href='${path(r.client)}/needs/${r.id}' dir=auto>${esc(r.title)}</a><small>${esc(TYPE_LABEL[r.type] ?? r.type)}</small></td>`
    + `<td>${r.videos}</td><td>${ago(new Date(r.created_at).toISOString(), p.now)}</td><td><span class='tag ${r.status === "escalated" ? "need fail" : live.has(r.status) ? "need wait" : "sched"}'>${esc(r.status)}</span></td><td>${esc(r.assignee)}</td><td class=act>${actions(r)}</td></tr>`).join("");
  const table = rows.length ? `<div class=tw><table class=full><thead><tr><th>Account</th><th>Task</th><th>Videos</th><th>Age</th><th>Status</th><th>Assignee</th><th></th></tr></thead><tbody>${body}</tbody></table></div>`
    : "<p class=hint>Nothing here: every account is self-serving.</p>";
  const html = `<h1>Operator queue</h1><p class=sub>Every account's open tasks. Escalated and ours first, then the oldest.</p>`
    + `<section class=card>${await metrics(p)}</section><section class=card style='margin-top:20px'><div class=row><h2>Tasks</h2>${filters}</div>${table}</section>`;
  return shell(p, "ops", `<div class=adm>${html}</div>`, "Operator queue");
}

/** POST /admin/needs/<client>/<id>: an operator's move on a task, audited as the operator's. */
export async function opsAct(p: Page, client: string, id: string, form: FormData): Promise<Response> {
  if (!/^[\w-]{1,64}$/.test(client) || !/^\d{1,12}$/.test(id)) throw new HttpError(404, "blocker", "no such task");
  const c = { env: p.env, client, by: p.user.id, now: p.now };
  const b = await blocker(c, Number(id));   // under that client only: another id is a 404
  const action = String(form.get("action") ?? "");
  if (action === "close") {
    const why = String(form.get("why") ?? "").trim().slice(0, 300);
    if (!why) throw new HttpError(400, "why", "say why it is closed");
    await move(c, b.id, "resolved", "operator", { why });
    await system(c, `task:${b.id}`, `Closed by the Tachyon team: ${why}`);
    await requeue(c, b.videos.filter((v) => v.resolved_at == null).map((v) => v.slot_id));   // the videos it held go on; the PC validates them again
  } else if (action === "escalate") {
    await move(c, b.id, "escalated", "operator", { why: "the operator" });
  } else if (action === "assign") {
    const to = String(form.get("to") ?? "");
    if (!ASSIGNEES.has(to)) throw new HttpError(400, "to", `assign to one of ${[...ASSIGNEES].join(", ")}`);
    if (!LIVE.includes(b.status)) throw new HttpError(409, "status", `the task is ${b.status}: nothing to assign`);
    if (to !== b.assignee) {
      await p.env.DB.batch([
        p.env.DB.prepare("UPDATE blockers SET assignee = ?, updated_at = ? WHERE id = ? AND client = ?").bind(to, p.now, b.id, client),
        p.env.DB.prepare("INSERT INTO blocker_events (blocker_id, client, at, by, actor, what, old, new, detail) VALUES (?, ?, ?, ?, 'operator', 'assignee', ?, ?, NULL)").bind(b.id, client, p.now, p.user.id, b.assignee, to),
      ]);
    }
  } else throw new HttpError(400, "action", "close, escalate or assign");
  return redirect("/admin/needs");
}
