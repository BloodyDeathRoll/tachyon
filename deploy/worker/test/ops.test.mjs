// The operator's queue (src/pages/ops.ts): every account's open tasks, ours and the escalated ones
// first; a member's "I need help" and three tries that did not fit reach it; the operator closes,
// escalates or reassigns, each audited as theirs; admins only. Acceptance 8 and 9 (as decided).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { blocker, events, raise } from "../src/blockers.ts";
import { OPS, setState } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
let lines;
let label;
let card;
const SLOT = "2037-w02-01";
const ctx = (client = "rosa") => ({ env, client, by: 1, now: Date.now() });

async function call(method, path, form, as = 1) {
  const headers = { Cookie: `s=${await mint({ sub: String(as), exp: NOW + 3600_000, ep: 0 }, SECRET)}` };
  let body;
  if (form) {
    body = new URLSearchParams(form).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  const res = await mf.dispatchFetch(`http://t${path}`, { method, headers, body, redirect: "manual" });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id = 'rosa'")
    .bind(JSON.stringify({ brand: "Rosa", cta: "Link in bio", destination: { kind: "link_in_bio" } })).run();
  await OPS.create_post(ctx(), { slot_id: SLOT, fields: {} });
  await setState(ctx(), SLOT, "BRIEFED", null, {});
  await OPS.set_files(ctx(), { slot_id: SLOT, files: { "meta.json": JSON.stringify({ title: "Clip" }) } });
  lines = (await raise(ctx(), { type: "missing_spoken_lines", scope: "video", scope_key: SLOT, title: "Write the lines you say", videos: [{ slot_id: SLOT, need: { must_say: ["x"], words: [3, 5] } }] })).id;
  label = (await raise(ctx(), { type: "system_fix", scope: "video", scope_key: `${SLOT}:ai-label`, title: "Instagram AI label", assignee: "operator", videos: [SLOT] })).id;
  await OPS.create_post(ctx("acme"), { slot_id: "2037-w02-09", fields: {} });
  card = (await raise(ctx("acme"), { type: "missing_closing_card", scope: "account", title: "Define your closing card", videos: ["2037-w02-09"] })).id;
});
after(() => mf.dispose());

test("admins only; every account's open tasks, ours first; the member sees ours as 'we are fixing this'", async () => {
  assert.equal((await call("GET", "/admin/needs")).status, 403);   // alice is a member, not an admin
  const q = (await call("GET", "/admin/needs", null, 3)).text;
  // the link: at the bottom of the sidebar, right above the admin's own tab, outside the account's menu (#176)
  assert.match(q, /<\/nav><nav class=ops><a href='\/admin\/needs' class='on'>[^]*?Operator queue<\/a><\/nav><a class='me/);
  assert.doesNotMatch((await call("GET", "/rosa")).text, /Operator queue|class=ops/);   // a member's sidebar has none
  assert.match((await call("GET", "/rosa", null, 3)).text, /<nav class=ops><a href='\/admin\/needs' class=''>/);   // not marked on another page
  const order = [...q.matchAll(/href='\/(\w+)\/needs\/(\d+)'/g)].map((m) => `${m[1]}:${m[2]}`);
  assert.deepEqual(order, [`rosa:${label}`, `rosa:${lines}`, `acme:${card}`]);
  assert.match(q, /Ours to fix/);
  assert.match((await call("GET", `/rosa/v/${SLOT}`)).text, /We are fixing this\. Nothing is needed from you\./);
  assert.equal((await call("GET", `/rosa/needs/${label}`)).status, 404);   // not the member's to open
  assert.equal((await call("GET", `/rosa/needs/${label}`, null, 3)).status, 200);   // the operator's
  assert.match((await call("GET", "/admin/needs?client=acme", null, 3)).text, new RegExp(`acme/needs/${card}`));
  assert.doesNotMatch((await call("GET", "/admin/needs?client=acme", null, 3)).text, new RegExp(`rosa/needs/${lines}`));
});

test("no answer never escalates by time; 'I need help' and three misfits do", async () => {
  assert.equal((await blocker(ctx(), lines)).status, "open");   // it waits: there is no deadline
  for (let i = 0; i < 3; i++) await call("POST", `/rosa/needs/${lines}`, { [`l:${SLOT}`]: "no" });
  assert.equal((await blocker(ctx(), lines)).status, "escalated");
  assert.deepEqual((await events(ctx(), lines)).filter((e) => e.what === "rejected").length, 3);
  const acme = ctx("acme");
  const r = await call("POST", `/acme/needs/${card}/help`, null, 3);
  assert.equal(r.status, 303);
  assert.equal((await blocker(acme, card)).status, "escalated");
  assert.match((await call("GET", "/admin/needs", null, 3)).text, /<tr class=esc>/);
  assert.equal((await call("POST", `/rosa/needs/${card}/help`)).status, 404);   // another account's task, under this one: not there
});

test("the operator closes with a reason, reassigns, and the trail says it was them", async () => {
  assert.equal((await call("POST", `/admin/needs/rosa/${label}`, { action: "close", why: "" }, 3)).status, 400);
  assert.equal((await call("POST", `/admin/needs/rosa/${label}`, { action: "close", why: "Label turned on" })).status, 403);
  assert.equal((await call("POST", `/admin/needs/rosa/${label}`, { action: "close", why: "Label turned on" }, 3)).status, 303);
  const b = await blocker(ctx(), label);
  assert.equal(b.status, "resolved");
  assert.deepEqual((await events(ctx(), label)).at(-1), { ...(await events(ctx(), label)).at(-1), actor: "operator", by: 3, what: "status", new: "resolved", detail: { why: "Label turned on" } });
  await call("POST", `/admin/needs/acme/${card}`, { action: "assign", to: "operator" }, 3);
  assert.equal((await blocker(ctx("acme"), card)).assignee, "operator");
  assert.deepEqual((await events(ctx("acme"), card)).at(-1).what, "assignee");
  assert.equal((await call("POST", `/admin/needs/rosa/${card}`, { action: "escalate" }, 3)).status, 404);   // its id under the wrong account
});

test("I need help on a task that is not open posts nothing; a closed task can't be reassigned", async () => {
  const msgs = async (id) => (await env.DB.prepare("SELECT count(*) AS n FROM messages WHERE target = ?").bind(`task:${id}`).first()).n;
  const acme = ctx("acme");
  const before = await msgs(card);   // escalated above: already with the team
  await call("POST", `/acme/needs/${card}/help`, null, 3);
  await call("POST", `/acme/needs/${card}/help`, null, 3);   // a replay
  assert.equal(await msgs(card), before);
  assert.equal((await blocker(acme, card)).status, "escalated");
  assert.equal((await call("POST", `/admin/needs/rosa/${label}`, { action: "assign", to: "member" }, 3)).status, 409);   // closed above
  assert.equal((await blocker(ctx(), label)).assignee, "operator");
});

test("an admin answering for an account of their own is its member; for another account, the operator", async () => {
  const slot = "2037-w02-02";
  await OPS.create_post(ctx("acme"), { slot_id: slot, fields: {} });
  const id = (await raise(ctx("acme"), { type: "missing_spoken_lines", scope: "video", scope_key: slot, title: "Write the lines you say", videos: [{ slot_id: slot, need: { must_say: ["x"], words: [3, 5] } }] })).id;
  await call("POST", `/acme/needs/${id}`, { [`l:${slot}`]: "the x line" }, 3);
  assert.equal((await events(ctx("acme"), id)).find((e) => e.what === "supplied").actor, "operator");   // root is no member of acme
  await env.DB.prepare("INSERT INTO memberships (user, client) VALUES (3, 'acme')").run();
  const slot2 = "2037-w02-03";
  await OPS.create_post(ctx("acme"), { slot_id: slot2, fields: {} });
  const own = (await raise(ctx("acme"), { type: "missing_spoken_lines", scope: "video", scope_key: slot2, title: "Write the lines you say", videos: [{ slot_id: slot2, need: { must_say: ["x"], words: [3, 5] } }] })).id;
  await call("POST", `/acme/needs/${own}`, { [`l:${slot2}`]: "the x line" }, 3);
  assert.equal((await events(ctx("acme"), own)).find((e) => e.what === "supplied").actor, "member");   // now theirs: as its member
  await env.DB.prepare("DELETE FROM memberships WHERE user = 3 AND client = 'acme'").run();
});

test("a task the team handed back counts its misfits again from zero", async () => {
  await call("POST", `/admin/needs/rosa/${lines}`, { action: "assign", to: "member" }, 3);
  await env.DB.prepare("UPDATE blockers SET status = 'open' WHERE id = ?").bind(lines).run();
  await env.DB.prepare("INSERT INTO blocker_events (blocker_id, client, at, by, actor, what, old, new) VALUES (?, 'rosa', ?, 3, 'operator', 'status', 'escalated', 'open')").bind(lines, Date.now()).run();   // the team reopened it
  await call("POST", `/rosa/needs/${lines}`, { [`l:${SLOT}`]: "no" });
  assert.equal((await blocker(ctx(), lines)).status, "open");   // one try since: not escalated again
});
