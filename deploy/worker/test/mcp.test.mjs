// The MCP endpoint (docs/MCP-SPEC.md): OAuth tied to the Tachyon sign-in, both protocol eras, the
// tools going through the pages' own handlers, the journal's via, the preview links, Sign out.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { OPS, setState } from "../src/db.ts";
import { d1Kv } from "../src/oauthstore.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
before(async () => {
  ({ mf, env } = await start());
});
after(() => mf.dispose());

const O = "https://t";
const CB = "https://claude.ai/api/mcp/auth_callback";
const cookieFor = async (id) => `s=${await mint({ sub: String(id), exp: NOW + 3600_000, ep: (await env.DB.prepare("SELECT session_epoch FROM users WHERE id = ?").bind(id).first()).session_epoch }, SECRET)}`;
const ctx = () => ({ env, client: "rosa", by: 1, now: Date.now() });
const b64url = (b) => Buffer.from(b).toString("base64url");

async function fetchT(path, init = {}) {
  return mf.dispatchFetch(`${O}${path}`, { redirect: "manual", ...init });
}

/** Register as Claude does (DCR), sign in, consent, exchange the code: the access token. */
async function connect(user = 1, { deny = false } = {}) {
  const reg = await fetchT("/oauth/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [CB], client_name: "Claude", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const { client_id } = await reg.json();
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: "S256", state: "st8", scope: "tachyon offline_access", resource: `${O}/mcp` });
  const s = await cookieFor(user);
  const page = await fetchT(`/oauth/authorize?${q}`, { headers: { Cookie: s } });
  assert.equal(page.status, 200, await page.clone().text());
  const html = await page.text();
  assert.match(html, /Allow Claude to use Tachyon as you\?/);
  assert.match(html, /claude\.ai/); // where the access goes
  const handle = /name=handle value='([^']+)'/.exec(html)[1];
  const consent = (page.headers.getSetCookie?.() ?? [page.headers.get("Set-Cookie")]).map((c) => c.split(";")[0]).join("; ");
  const done = await fetchT(`/oauth/authorize?${q}`, {
    method: "POST", headers: { Cookie: `${s}; ${consent}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: deny ? "deny" : "approve", offline: "1" }).toString(),
  });
  assert.equal(done.status, 302, await done.clone().text());
  const back = new URL(done.headers.get("Location"));
  assert.equal(`${back.origin}${back.pathname}`, CB);
  assert.equal(back.searchParams.get("state"), "st8");
  if (deny) return { error: back.searchParams.get("error") };
  const tok = await fetchT("/oauth/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: CB, client_id, code_verifier: verifier, resource: `${O}/mcp` }).toString(),
  });
  assert.equal(tok.status, 200, await tok.clone().text());
  return { ...(await tok.json()), client_id };
}

let token;
let grant; // the whole token response: its refresh token and client
let n = 0;
/** One JSON-RPC call; `modern` sends the 2026-07-28 headers and _meta. */
async function rpc(method, params = {}, { modern = false, headers = {}, bearer = token } = {}) {
  const h = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) };
  let p = params;
  if (modern) {
    Object.assign(h, { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method }, method === "tools/call" ? { "Mcp-Name": params.name } : {});
    p = { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } };
  }
  Object.assign(h, headers);
  const r = await fetchT("/mcp", { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params: p }) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
}

async function call(name, args, opts) {
  const r = await rpc("tools/call", { name, arguments: args }, opts);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.result;
}

let day = 0;
async function waiting(slot, { file = true, state = "NEEDS_APPROVAL" } = {}) {
  const at = new Date(Date.UTC(2099, 0, 5 + day++, 18, 30)).toISOString().replace(".000Z", "+00:00"); // a slot of its own
  await OPS.create_post(ctx(), { slot_id: slot, fields: { scheduled_at: at } });
  for (const s of ["BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL"].slice(0, ["BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL"].indexOf(state) + 1)) await setState(ctx(), slot, s, null, {});
  await OPS.set_files(ctx(), { slot_id: slot, files: { "caption.txt": `Caption of ${slot}\n`, "meta.json": JSON.stringify({ title: `Video ${slot}`, film: { engine: "html" } }) } });
  if (file) {
    await env.MEDIA.put(`rosa/${slot}/v.mp4`, "not really mp4");
    await env.MEDIA.put(`rosa/${slot}/c.jpg`, "jpg");
    await env.DB.prepare("UPDATE posts SET r2_key = ?, cover_key = ? WHERE slot_id = ?").bind(`rosa/${slot}/v.mp4`, `rosa/${slot}/c.jpg`, slot).run();
  }
}

test("discovery: the resource and the authorization server, and a 401 that points at them", async () => {
  const pr = await (await fetchT("/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(pr.resource, `${O}/mcp`);
  assert.deepEqual(pr.authorization_servers, [O]);
  const as = await (await fetchT("/.well-known/oauth-authorization-server")).json();
  assert.equal(as.registration_endpoint, `${O}/oauth/register`);
  assert.equal(as.authorization_endpoint, `${O}/oauth/authorize`);
  assert.ok(as.code_challenge_methods_supported.includes("S256"));
  const r = await rpc("tools/list", {}, { bearer: null });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("WWW-Authenticate"), /resource_metadata="https:\/\/t\/\.well-known\/oauth-protected-resource\/mcp"/);
  assert.equal((await rpc("tools/list", {}, { bearer: "nope" })).status, 401);
});

test("authorize: no session goes to the sign-in page and back; Deny returns access_denied", async () => {
  const r = await fetchT("/oauth/authorize?client_id=x");
  assert.equal(r.status, 302);
  assert.match(r.headers.get("Location"), /\/login\?next=%2Foauth%2Fauthorize%3Fclient_id%3Dx$/);
  assert.equal((await connect(1, { deny: true })).error, "access_denied");
});

test("legacy era: initialize, tools/list with every tool of the spec, ping", async () => {
  grant = await connect(1);
  token = grant.access_token;
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  assert.equal(init.body.result.serverInfo.name, "tachyon");
  assert.equal((await rpc("initialize", { protocolVersion: "1999-01-01" })).body.result.protocolVersion, "2025-11-25");
  assert.deepEqual((await rpc("ping")).body.result, {});
  const notif = await fetchT("/mcp", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  assert.equal(notif.status, 202);
  assert.equal((await fetchT("/mcp", { headers: { Authorization: `Bearer ${token}` } })).status, 405);
  const names = (await rpc("tools/list")).body.result.tools.map((t) => t.name);
  for (const want of [
    "list_projects", "list_statuses", "list_videos", "get_video", "get_activity", "get_overview", "get_calendar", "get_insights", "list_music", "list_byhand_candidates", "get_settings", "get_setup", "list_pcs",
    "approve_video", "request_revision", "regenerate_video", "retry_job", "retry_publish", "revoke_approval", "publish_now", "pause_video", "resume_video", "set_custom_time", "edit_caption", "edit_first_comment", "generate_caption",
    "set_music", "make_formats", "set_auto_replies", "set_ai_label", "link_posted_by_hand", "remove_from_instagram", "delete_video",
    "prepare_week", "continue_week", "set_auto_prepare", "move_video", "new_video", "upload_video",
    "set_post_times", "set_auto_reply", "set_emergency_stop", "sync_instagram", "rotate_muse_key", "upload_followers_export",
    "save_setup", "add_source", "remove_source", "start_study", "import_research", "stop_study", "retry_study", "answer_questions", "save_industry_file", "approve_setup", "study_again", "request_study_changes", "export_setup",
    "connect_instagram", "disconnect_instagram", "admin_invite", "admin_remove_user", "admin_add_member", "admin_drop_member", "admin_create_client",
  ]) assert.ok(names.includes(want), `missing tool ${want}`);
  const pub = (await rpc("tools/list")).body.result.tools.find((t) => t.name === "publish_now");
  assert.equal(pub.annotations.destructiveHint, true);
  assert.deepEqual(pub.inputSchema.required, ["project", "id", "confirm"]);
});

test("modern era: server/discover, the headers checked, an unknown version refused", async () => {
  const d = await rpc("server/discover", {}, { modern: true });
  assert.equal(d.status, 200);
  assert.ok(d.body.result.supportedVersions.includes("2026-07-28"));
  assert.equal(d.body.result.resultType, "complete");
  assert.equal(d.body.result._meta["io.modelcontextprotocol/serverInfo"].name, "tachyon");
  const l = await rpc("tools/list", {}, { modern: true });
  assert.ok(l.body.result.ttlMs > 0 && l.body.result.cacheScope);
  const bad = await rpc("tools/list", {}, { modern: true, headers: { "Mcp-Method": "tools/call" } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, -32020);
  const name = await rpc("tools/call", { name: "list_projects", arguments: {} }, { modern: true, headers: { "Mcp-Name": "list_videos" } });
  assert.equal(name.body.error.code, -32020);
  const ver = await rpc("tools/list", {}, { headers: { "MCP-Protocol-Version": "1900-01-01" } });
  assert.equal(ver.status, 400);
  assert.equal(ver.body.error.code, -32022);
  assert.deepEqual(ver.body.error.data.requested, "1900-01-01");
  assert.equal((await rpc("nope/nope", {}, { modern: true })).status, 404);
  const projects = await call("list_projects", {}, { modern: true });
  assert.equal(projects.resultType, "complete");
  assert.deepEqual(projects.structuredContent.projects.map((p) => p.id), ["rosa"]);
});

test("a video: listed with its actions, approved through the page's handler, journaled via Claude", async () => {
  await waiting("m1");
  await waiting("m2", { file: false });
  const list = (await call("list_videos", { project: "rosa" })).structuredContent.videos;
  const m1 = list.find((v) => v.id === "m1");
  const m2 = list.find((v) => v.id === "m2");
  assert.equal(m1.label, "Needs approval");
  assert.ok(m1.available_actions.includes("approve_video") && m1.available_actions.includes("request_revision"));
  assert.equal(m2.label, "Waiting for the file");
  assert.ok(!m2.available_actions.includes("approve_video"));
  const r = await call("approve_video", { project: "rosa", id: "m1" });
  assert.equal(r.isError, false, JSON.stringify(r));
  assert.equal(r.structuredContent.video.state, "APPROVED");
  const rows = (await env.DB.prepare("SELECT action, via, by, outcome FROM journal WHERE target = 'm1' ORDER BY id DESC LIMIT 2").all()).results;
  assert.deepEqual(rows.map((x) => [x.action, x.via, x.by]), [["post.state", "claude", 1], ["mcp.approve_video", "claude", 1]]); // the call's own row first, then the page's
  assert.equal(JSON.parse(rows[1].outcome).ok, true);
  // refused as the page refuses: the same sentence
  const no = await call("approve_video", { project: "rosa", id: "m2" });
  assert.equal(no.isError, true);
  assert.match(no.content[0].text, /not online yet/);
  // what cannot be undone asks for confirm first
  const pub = await call("publish_now", { project: "rosa", id: "m1" });
  assert.equal(pub.isError, true);
  assert.match(pub.content[0].text, /confirm: true/);
  assert.equal((await call("pause_video", { project: "rosa", id: "m1" })).structuredContent.video.state, "PAUSED");
  // another user's project is not reachable
  assert.equal((await call("get_overview", { project: "acme" })).isError, true);
  const act = (await call("get_activity", { project: "rosa", since: "2000-01-01T00:00:00Z" })).structuredContent.events;
  assert.ok(act.some((e) => e.kind === "mcp.approve_video" && e.via === "claude"));
});

test("get_video: the preview links play without sign-in for an hour, a changed or late one does not", async () => {
  await waiting("pv1");
  const v = (await call("get_video", { project: "rosa", id: "pv1" })).structuredContent;
  assert.equal(v.caption, "Caption of pv1");
  const u = new URL(v.preview_url);
  const ok = await fetchT(u.pathname + u.search);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "not really mp4");
  assert.equal((await fetchT(u.pathname + u.search, { headers: { Range: "bytes=0-3" } })).status, 206);
  const bad = new URLSearchParams(u.search);
  bad.set("sig", "0".repeat(64));
  assert.equal((await fetchT(`${u.pathname}?${bad}`)).status, 404);
  const late = new URLSearchParams(u.search);
  late.set("exp", String(Date.now() - 1));
  assert.equal((await fetchT(`${u.pathname}?${late}`)).status, 404);
  assert.equal((await fetchT(u.pathname.replace("/video", "/cover") + u.search)).status, 404); // signed for the video only
  assert.equal((await fetchT(new URL(v.thumbnail_url).pathname + new URL(v.thumbnail_url).search)).status, 200);
});

test("settings and the week go through their pages too", async () => {
  const r = await call("set_post_times", { project: "rosa", times: ["08:30", "20:30"], tz_offset_min: -120 });
  assert.deepEqual(r.structuredContent.settings.publishing_times_utc, ["06:30", "18:30"]);
  const stop = await call("set_emergency_stop", { project: "rosa", on: true });
  assert.equal(stop.structuredContent.settings.emergency_stop, true);
  assert.equal((await call("set_emergency_stop", { project: "rosa", on: false })).isError, true); // off asks for confirm
  assert.equal((await call("set_emergency_stop", { project: "rosa", on: false, confirm: true })).structuredContent.settings.emergency_stop, false);
  const wk = await call("prepare_week", { project: "rosa", week: "2099-W02", instructions: "surf" });
  assert.equal(wk.structuredContent.overview.week.job.kind, "plan");
  const key = await call("rotate_muse_key", { project: "rosa", confirm: true });
  assert.match(key.structuredContent.key, /\S{20,}/);
  const out = (await env.DB.prepare("SELECT outcome FROM journal WHERE action = 'mcp.rotate_muse_key'").first()).outcome;
  assert.ok(!out.includes(key.structuredContent.key)); // the key is not kept in the journal
});

test("every read tool answers; the everyday actions change what the page shows", async () => {
  await waiting("e1");
  for (const [name, args] of [
    ["list_statuses", {}], ["list_projects", {}], ["list_pcs", {}], ["list_videos", { project: "rosa", status: "Needs approval" }], ["list_videos", { project: "rosa", week: "2099-W02" }],
    ["get_video", { project: "rosa", id: "e1" }], ["get_activity", { project: "rosa" }], ["get_overview", { project: "rosa" }], ["get_calendar", { project: "rosa", from: "2099-01-01T00:00:00Z", to: "2099-02-01T00:00:00Z" }],
    ["get_insights", { project: "rosa", days: 90 }], ["list_music", { project: "rosa" }], ["get_settings", { project: "rosa" }], ["get_setup", { project: "rosa" }], ["connect_instagram", { project: "rosa" }],
  ]) {
    const r = await call(name, args);
    assert.equal(r.isError, false, `${name}: ${r.content[0].text}`);
  }
  assert.match((await call("export_setup", { project: "rosa" })).content[0].text, /no industry file to export yet/); // the page's own refusal
  const st = (await call("list_statuses", {})).structuredContent.video_states;
  assert.ok(st.find((x) => x.state === "FAILED").actions.includes("retry_publish"));
  assert.equal((await call("get_calendar", { project: "rosa", from: "2099-01-01T00:00:00Z", to: "2099-02-01T00:00:00Z" })).structuredContent.videos.some((v) => v.id === "e1"), true);
  assert.equal((await call("edit_caption", { project: "rosa", id: "e1", caption: "New words" })).structuredContent.video.id, "e1");
  assert.equal((await call("get_video", { project: "rosa", id: "e1" })).structuredContent.caption, "New words");
  await call("edit_first_comment", { project: "rosa", id: "e1", text: "Which spot?" });
  assert.equal((await call("get_video", { project: "rosa", id: "e1" })).structuredContent.first_comment, "Which spot?");
  await call("set_ai_label", { project: "rosa", id: "e1", value: true });
  await call("set_auto_replies", { project: "rosa", id: "e1", custom: true, comments: true });
  const v = (await call("get_video", { project: "rosa", id: "e1" })).structuredContent;
  assert.equal(v.ai_label, true);
  assert.equal(v.replies.custom, true);
  assert.equal(v.replies.comments, true);
  assert.equal((await call("set_custom_time", { project: "rosa", id: "e1", at: "2099-03-01T10:15:00+02:00" })).structuredContent.video.scheduled_at, "2099-03-01T08:15:00+00:00");
  assert.equal((await call("set_custom_time", { project: "rosa", id: "e1", at: "2099-03-01T10:15:00" })).isError, true); // no offset: refused, not guessed
  const rv = await call("request_revision", { project: "rosa", id: "e1", instructions: "Faster cuts" });
  assert.equal(rv.structuredContent.video.state, "REJECTED");
  assert.equal((await env.DB.prepare("SELECT kind FROM jobs WHERE slot_id = 'e1' ORDER BY id DESC").first()).kind, "revise");
  const nv = await call("new_video", { project: "rosa", at: "2099-04-01T06:30:00+00:00", prompt: "A spot film" });
  assert.equal(nv.isError, false, nv.content[0].text);
  const id = nv.structuredContent.video.id;
  assert.equal((await call("delete_video", { project: "rosa", id })).isError, true); // confirm first
  assert.equal((await call("delete_video", { project: "rosa", id, confirm: true })).isError, true); // a job is making it: refused as on the page
  assert.equal((await call("set_auto_prepare", { project: "rosa", on: true })).isError, false);
  assert.equal((await call("get_overview", { project: "rosa" })).structuredContent.week.auto_prepare, true);
  assert.equal((await call("nope_tool", {})).isError, true);
});

test("admin tools are for admins, journaled with no project; Sign out ends Claude's access, refresh too", async () => {
  assert.equal((await call("admin_create_client", { id: "zz", name: "Zz" })).isError, true); // alice is no admin
  const root = (await connect(3)).access_token;
  const made = await call("admin_create_client", { id: "zz", name: "Zz" }, { bearer: root });
  assert.equal(made.isError, false, made.content[0].text);
  const row = await env.DB.prepare("SELECT client, by, via, outcome FROM journal WHERE action = 'mcp.admin_create_client' ORDER BY id DESC").first();
  assert.deepEqual([row.client, row.by, row.via, JSON.parse(row.outcome).ok], ["", 3, "claude", true]);
  assert.ok((await call("admin_list", {}, { bearer: root })).structuredContent.projects.some((c) => c.id === "zz"));
  const refresh = () => fetchT("/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: grant.refresh_token, client_id: grant.client_id }).toString() });
  const fresh = await refresh();
  assert.equal(fresh.status, 200, await fresh.clone().text()); // still signed in: refresh works
  grant = { ...grant, ...(await fresh.json()) };
  await fetchT("/auth/logout", { method: "POST", headers: { Cookie: await cookieFor(1) } });
  const r = await rpc("tools/list", {}, { bearer: grant.access_token });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("WWW-Authenticate"), /invalid_token/);
  const late = await refresh();
  assert.equal(late.status, 400);
  assert.equal((await late.json()).error, "invalid_grant"); // no new token after Sign out: Claude connects again
});

test("the OAuth store over D1: json and text, a TTL, a prefix listed page by page", async () => {
  let now = 1_000_000;
  const kv = d1Kv(env.DB, () => now);
  await kv.put("grant:7:a", JSON.stringify({ x: 1 }));
  await kv.put("grant:7:b", "two", { expirationTtl: 60 });
  await kv.put("grant:7:c", "three");
  await kv.put("grant:70:z", "other user");
  assert.deepEqual(await kv.get("grant:7:a", { type: "json" }), { x: 1 });
  assert.equal(await kv.get("grant:7:b"), "two");
  const p1 = await kv.list({ prefix: "grant:7:", limit: 2 });
  assert.deepEqual(p1.keys.map((k) => k.name), ["grant:7:a", "grant:7:b"]);
  assert.equal(p1.list_complete, false);
  const p2 = await kv.list({ prefix: "grant:7:", limit: 2, cursor: p1.cursor });
  assert.deepEqual(p2.keys.map((k) => k.name), ["grant:7:c"]);
  assert.equal(p2.list_complete, true);
  now += 61_000; // past b's TTL
  assert.equal(await kv.get("grant:7:b"), null);
  assert.deepEqual((await kv.list({ prefix: "grant:7:" })).keys.map((k) => k.name), ["grant:7:a", "grant:7:c"]);
  await kv.delete("grant:7:a");
  assert.equal(await kv.get("grant:7:a"), null);
  await kv.put("grant:7:c", "replaced");
  assert.equal(await kv.get("grant:7:c", "text"), "replaced");
});
