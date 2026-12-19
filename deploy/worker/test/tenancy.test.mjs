// Tenant isolation across the Member Action Center, in one place: a member of one account reaches
// nothing of another's through any route, by any id; another account's thing under one's own
// address is a 404 (not there), another account's address is a 403 (not a member); uploads are
// checked by their bytes and size and kept under the account's own prefix; and the audit trail
// names who did each submission, override and operator move. Acceptance 10 of the spec.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { events, raise } from "../src/blockers.ts";
import { OPS, setState } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
let mine;
let theirs;
let theirMsg;
let myMsg;
const ctx = (client) => ({ env, client, by: 1, now: Date.now() });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);
const SEEN = /Rosa&#39;s lines|Rosa's lines/;
const big = (n) => { const b = new Uint8Array(n); b.set(PNG); return b; };   // a real PNG's first bytes, then padding: only its size is wrong
const cookie = async (as) => `s=${await mint({ sub: String(as), exp: NOW + 3600_000, ep: 0 }, SECRET)}`;

async function call(method, path, { as = 1, form, json, multipart } = {}) {
  const headers = { Cookie: await cookie(as) };
  let body;
  if (form) {
    body = new URLSearchParams(form).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  if (json) {
    body = JSON.stringify(json);
    headers["Content-Type"] = "application/json";
  }
  if (multipart) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(multipart)) fd.append(k, v instanceof Uint8Array ? new Blob([v]) : v, ...(v instanceof Uint8Array ? ["f.png"] : []));
    const m = new Request("http://x", { method: "POST", body: fd });   // serialized here: dispatchFetch sends a FormData as text
    body = new Uint8Array(await m.arrayBuffer());
    headers["Content-Type"] = m.headers.get("Content-Type");
    headers["Content-Length"] = String(body.length);
  }
  const res = await mf.dispatchFetch(`http://t${path}`, { method, headers, body, redirect: "manual" });
  return { status: res.status, text: await res.text() };
}

before(async () => {
  ({ mf, env } = await start());
  for (const [client, slot] of [["rosa", "2038-w01-01"], ["acme", "2038-w01-09"]]) {
    await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id = ?")
      .bind(JSON.stringify({ brand: client, cta: "Link in bio", destination: { kind: "link_in_bio" }, logo_key: `${client}/brand/logo.png` }), client).run();
    await env.MEDIA.put(`${client}/brand/logo.png`, PNG);
    await OPS.create_post(ctx(client), { slot_id: slot, fields: {} });
    await setState(ctx(client), slot, "BRIEFED", null, {});
    await OPS.set_files(ctx(client), { slot_id: slot, files: { "meta.json": JSON.stringify({ title: `${client} clip` }) } });
  }
  mine = (await raise(ctx("rosa"), { type: "missing_spoken_lines", scope: "video", scope_key: "2038-w01-01", title: "Rosa's lines", videos: [{ slot_id: "2038-w01-01", need: { must_say: ["x"] } }] })).id;
  theirs = (await raise(ctx("acme"), { type: "missing_spoken_lines", scope: "video", scope_key: "2038-w01-09", title: "Acme's lines", videos: [{ slot_id: "2038-w01-09", need: { must_say: ["y"] } }] })).id;
  // an acme thread with a file, written by root (an admin of every account)
  assert.equal((await call("POST", "/acme/thread", { as: 3, multipart: { target: `task:${theirs}`, body: "acme only", file: PNG } })).status, 303);
  theirMsg = (await env.DB.prepare("SELECT id FROM messages WHERE client = 'acme' AND file_key IS NOT NULL").first()).id;
  // and a rosa thread with a file, written by alice (rosa's member)
  assert.equal((await call("POST", "/rosa/thread", { multipart: { target: `task:${mine}`, body: "rosa only", file: new Uint8Array([...PNG, 8]) } })).status, 303);
  myMsg = (await env.DB.prepare("SELECT id FROM messages WHERE client = 'rosa' AND file_key IS NOT NULL").first()).id;
});
after(() => mf.dispose());

test("another account's task, video or file under one's own address: 404 on every route; one's own: there", async () => {
  // the control: the same routes reach one's own things
  for (const path of [`/rosa/needs/${mine}`, "/rosa/v/2038-w01-01", `/rosa/files/${myMsg}`, "/rosa/settings/brand/logo"]) assert.equal((await call("GET", path)).status, 200, path);
  assert.match((await call("GET", `/rosa/needs/${mine}`)).text, SEEN);   // what the signed-out check below must not find is there for the owner
  const snapshot = async () => ({
    media: (await env.MEDIA.list()).objects.map((o) => o.key).sort(),
    messages: (await env.DB.prepare("SELECT count(*) AS n FROM messages").first()).n,
    drafts: (await env.DB.prepare("SELECT count(*) AS n FROM blocker_drafts").first()).n,
    tasks: (await env.DB.prepare("SELECT id, status, assignee, updated_at FROM blockers ORDER BY id").all()).results,
    videos: (await env.DB.prepare("SELECT blocker_id, slot_id, value, resolved_at FROM blocker_videos ORDER BY blocker_id, slot_id").all()).results,
    jobs: (await env.DB.prepare("SELECT count(*) AS n FROM jobs").first()).n,
  });
  const was = await snapshot();
  const routes = [
    ["GET", `/rosa/needs/${theirs}`], ["POST", `/rosa/needs/${theirs}`, { form: { "l:2038-w01-09": "y y y" } }],
    ["POST", `/rosa/needs/${theirs}/draft`, { json: { slot_id: "2038-w01-09", text: "x" } }], ["POST", `/rosa/needs/${theirs}/suggest`, { json: { slot_id: "2038-w01-09" } }],
    ["POST", `/rosa/needs/${theirs}/help`], ["GET", "/rosa/v/2038-w01-09"], ["GET", `/rosa/files/${theirMsg}`],
    ["POST", "/rosa/thread", { multipart: { target: `task:${theirs}`, body: "hi" } }], ["POST", "/rosa/thread", { multipart: { target: "video:2038-w01-09", body: "hi" } }],
  ];
  for (const [method, path, opts] of routes) assert.equal((await call(method, path, opts)).status, 404, `${method} ${path}`);
  // an id that is nobody's is not there either (0 and "1 OR 1=1" never pass the route's own check)
  for (const id of [theirs + 100, 0, "1 OR 1=1"]) assert.equal((await call("GET", `/rosa/needs/${encodeURIComponent(id)}`)).status, 404, String(id));
  // nothing moved anywhere: no file, message, draft, task, video answer or job of anyone's
  assert.deepEqual(await snapshot(), was);
  assert.deepEqual((await events(ctx("acme"), theirs)).map((e) => e.what), ["created", "video_added"]);
});

test("another account's address: 403 for a member who is not its member; no member at all reaches nothing", async () => {
  for (const path of [`/acme/needs/${theirs}`, "/acme/settings/brand", "/acme/settings/brand/logo", `/acme/files/${theirMsg}`, "/acme"]) {
    assert.equal((await call("GET", path)).status, 403, path);   // alice is rosa's member only
    assert.equal((await call("GET", path.replace("/acme", "/rosa"), { as: 2 })).status, 403, path);   // bob is nobody's
  }
  const logo = await mf.dispatchFetch("http://t/api/brand/acme/logo", { headers: { Authorization: `Bearer ${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}` } });
  assert.equal(logo.status, 403);
  assert.equal((await call("GET", "/admin/needs")).status, 403);
  // and no one signed in reaches nothing at all
  for (const path of [`/rosa/needs/${mine}`, `/rosa/files/${myMsg}`, "/rosa/settings/brand/logo", "/rosa"]) {
    const res = await mf.dispatchFetch(`http://t${path}`, { redirect: "manual" });
    const text = await res.text();
    assert.ok([302, 303, 401].includes(res.status), `${path}: ${res.status}`);   // sent to sign in, never served
    assert.doesNotMatch(text, SEEN, path);
  }
  assert.equal((await mf.dispatchFetch("http://t/api/brand/rosa/logo")).status, 401);   // the PC's route with no token
});

test("uploads: checked by bytes and size, kept under the account's own prefix", async () => {
  const keys = async () => (await env.MEDIA.list()).objects.map((o) => o.key).sort();
  const before = await keys();
  assert.ok(before.every((k) => k.startsWith("rosa/") || k.startsWith("acme/")), before.join());
  assert.ok(before.some((k) => /^acme\/threads\/[\w-]+\.png$/.test(k)));   // root's upload on acme: acme's prefix
  assert.ok(before.some((k) => /^rosa\/threads\/[\w-]+\.png$/.test(k)));   // alice's on rosa: rosa's
  const html = new TextEncoder().encode("<!doctype html><script>x</script>");
  assert.equal((await call("POST", "/rosa/thread", { multipart: { target: `task:${mine}`, body: "", file: html } })).status, 400);
  assert.equal((await call("POST", "/rosa/settings/brand", { multipart: { brand: "R", cta: "C", kind: "link_in_bio", logo: html } })).status, 422);
  assert.equal((await call("POST", "/rosa/thread", { multipart: { target: `task:${mine}`, body: "", file: big(11 * 1024 * 1024) } })).status, 413);   // a real PNG, too large
  const logo = await call("POST", "/rosa/settings/brand", { multipart: { brand: "R", cta: "C", kind: "link_in_bio", logo: big(2 * 1024 * 1024 + 1) } });
  assert.equal(logo.status, 422);
  assert.match(logo.text, /The logo is larger than 2 MB\./);
  assert.deepEqual(await keys(), before);   // nothing refused was kept
  const ok = await call("POST", "/rosa/settings/brand", { multipart: { brand: "R", cta: "C", kind: "link_in_bio", logo: new Uint8Array([...PNG, 9]) } });
  assert.equal(ok.status, 303);
  const added = (await keys()).filter((k) => !before.includes(k));
  assert.equal(added.length, 1);
  assert.match(added[0], /^rosa\/brand\/logo-[0-9a-f]{16}\.png$/);   // an accepted logo: under rosa's own prefix
});

test("the audit trail names who: the member's lines, the operator's lines, the operator's moves", async () => {
  await call("POST", `/rosa/needs/${mine}`, { form: { "l:2038-w01-01": "nope" } });   // a member's try that did not fit
  await call("POST", `/rosa/needs/${mine}`, { as: 3, form: { "l:2038-w01-01": "the x line" } });   // the operator writes it for them
  await call("POST", `/admin/needs/acme/${theirs}`, { as: 3, form: { action: "escalate" } });
  const r = (await events(ctx("rosa"), mine)).map((e) => [e.actor, e.by, e.what]);
  assert.deepEqual(r.filter(([, , w]) => w === "rejected" || w === "supplied"), [["member", 1, "rejected"], ["operator", 3, "supplied"]]);
  const last = (await events(ctx("acme"), theirs)).at(-1);
  assert.deepEqual([last.actor, last.by, last.what, last.new], ["operator", 3, "status", "escalated"]);
  assert.ok((await events(ctx("rosa"), mine)).every((e) => e.by === null || e.by === 1 || e.by === 3), "rosa's trail names only rosa's member and the operator");
});
