// A member's Windows PC, connected with one file (src/pc.ts, src/pages/pc.ts): the setup file
// and its one-time code, the page that hands out a new file when that code ran out, what the PC
// is handed (its token, its clients, the keys, the bundle) and the Account page's list.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { sweep } from "../src/cron.ts";
import { BUNDLE_KEY } from "../src/pc.ts";
import { mint, SESSION_TTL_MS, verify } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
before(async () => {
  ({ mf, env } = await start());
});
after(() => mf.dispose());

const session = (id) => mint({ sub: String(id), exp: NOW + SESSION_TTL_MS, ep: 0 }, SECRET);
const sha = (b) => createHash("sha256").update(b).digest("hex");

/** One request: `as` a signed-in browser (the cookie), `token` a PC (the header), or nobody. */
async function call(method, path, { as, token, body, form, raw, headers } = {}) {
  const h = { ...(headers ?? {}) };
  if (as) h.Cookie = `s=${await session(as)}`;
  if (token) h.Authorization = `Bearer ${token}`;
  let data;
  if (body) { h["Content-Type"] = "application/json"; data = JSON.stringify(body); }
  if (form) { h["Content-Type"] = "application/x-www-form-urlencoded"; data = new URLSearchParams(form).toString(); }
  if (raw) { h["Content-Length"] = String(raw.length); data = raw; }
  const res = await mf.dispatchFetch(`http://t${path}`, { method, headers: h, body: data, redirect: "manual" });
  const bytes = Buffer.from(await res.arrayBuffer());
  const text = bytes.toString("utf8");
  let json = null;
  try { json = JSON.parse(text); } catch { /* a page or a file */ }
  return { status: res.status, headers: res.headers, text, bytes, json };
}

const codeOf = (file) => /set "TACHYON_SETUP_CODE=([0-9a-f]{32})"/.exec(file)?.[1];

test("the setup file saves boot.ps1 and runs it from the disk: never a download run in one PowerShell command", async () => {
  const f = (await call("GET", "/pc/setup.cmd", { as: 1 })).text;
  // Microsoft Defender stops `powershell -WindowStyle Hidden -Command "iex (Invoke-RestMethod ...)"` as Trojan:Win32/ClickFix
  assert.doesNotMatch(f, /iex|Invoke-Expression|Invoke-RestMethod|Invoke-WebRequest|DownloadString|-Command|-EncodedCommand/i);
  assert.match(f, /"%SystemRoot%\\System32\\curl\.exe" -fsSL -A "tachyon-pc\/1" -o "%LOCALAPPDATA%\\Tachyon\\boot\.ps1" "%TACHYON_SETUP_API%\/pc\/boot\.ps1"\r\n/);
  assert.match(f, /if errorlevel 1 \(\r\n[\s\S]*exit \/b 1\r\n\)\r\n/); // Tachyon not reached: said in words, nothing run
  assert.match(f, /powershell\.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%LOCALAPPDATA%\\Tachyon\\boot\.ps1"\r\n$/);
  assert.ok(f.indexOf("curl.exe") < f.indexOf("powershell.exe"));
  for (const line of f.split("\r\n")) assert.ok(!/[^\x20-\x7e]/.test(line), line); // a .cmd is read in the PC's own code page
});

test("Connect this PC: the file carries the Worker's address and a code that is the PC's token, once", async () => {
  assert.equal((await call("GET", "/pc/setup.cmd")).status, 302); // nobody signed in: to the sign-in page
  const f = await call("GET", "/pc/setup.cmd", { as: 1 });
  assert.equal(f.status, 200);
  assert.equal(f.headers.get("Content-Disposition"), 'attachment; filename="Tachyon-Setup.cmd"');
  assert.match(f.text, /^@echo off\r\n/);
  assert.match(f.text, /set "TACHYON_SETUP_API=http:\/\/t"\r\n/);
  assert.match(f.text, /powershell\.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden/);
  assert.match(f.text, /set "PSModulePath="\r\n/); // opened from a PowerShell 7 window too
  const code = codeOf(f.text);
  assert.ok(code);
  // the code itself is not kept: only its sha256
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM pc_links WHERE code = ?").bind(code).first()).n, 0);
  assert.equal((await env.DB.prepare("SELECT user FROM pc_links WHERE code = ?").bind(sha(code)).first()).user, 1);

  const got = await call("POST", "/pc/link/redeem", { body: { code } });
  assert.equal(got.status, 200);
  const said = await verify(got.json.token, SECRET);
  assert.equal(said.sub, "1");
  assert.equal(said.k, "h"); // the PC's own token: the dashboard's Sign out does not end it
  assert.equal((await call("POST", "/pc/link/redeem", { body: { code } })).status, 404); // once
  // it works as a PC's token does, and no browser rides on it
  assert.equal((await call("POST", "/api/hosts", { token: got.json.token, body: { id: "tal-pc-1a2b3c", name: "TAL-PC", clients: [], caps: [] } })).status, 200);
  assert.equal((await call("GET", "/api/jobs/next?host=tal-pc-1a2b3c", { token: got.json.token })).status, 204);
  assert.equal((await mf.dispatchFetch("http://t/account", { headers: { Cookie: `s=${got.json.token}` }, redirect: "manual" })).status, 302);
});

test("a code no file carries, a malformed one and one that ran out give no token", async () => {
  assert.equal((await call("POST", "/pc/link/redeem", { body: { code: "0".repeat(32) } })).status, 404);
  assert.equal((await call("POST", "/pc/link/redeem", { body: { code: "nope" } })).status, 400);
  assert.equal((await call("POST", "/pc/link/redeem", { body: {} })).status, 400);
  const code = codeOf((await call("GET", "/pc/setup.cmd", { as: 1 })).text);
  await env.DB.prepare("UPDATE pc_links SET expires_at = ? WHERE code = ?").bind(Date.now() - 1, sha(code)).run();
  assert.equal((await call("POST", "/pc/link/redeem", { body: { code } })).status, 404);
  // the next file made sweeps the ones that ran out
  await call("GET", "/pc/setup.cmd", { as: 1 });
  assert.equal(await env.DB.prepare("SELECT 1 FROM pc_links WHERE code = ?").bind(sha(code)).first(), null);
});

test("a file that ran out: its page hands out a new file and approves nothing, whatever code a link brings", async () => {
  const code = "ab".repeat(16);
  assert.equal((await call("GET", "/pc/link")).status, 302); // sign in first, then back here
  const page = await call("GET", `/pc/link?code=${code}`, { as: 1 }); // a link somebody sent, with their own code in it
  assert.equal(page.status, 200);
  assert.match(page.text, /<div class=shell><aside>/); // the app's own shell
  assert.match(page.text, /Get a new setup file/);
  assert.match(page.text, /alice@example\.com/);
  assert.match(page.text, /<a class='btn pri' href='\/pc\/setup\.cmd' download='Tachyon-Setup\.cmd'>.*?Download the setup file<\/a>/);
  assert.doesNotMatch(page.text, new RegExp(`<form|Approve|${code}`));
  // nothing the signed-in user can open or send makes that code good
  const posted = await call("POST", "/pc/link", { as: 1, form: { code } });
  assert.ok(posted.status === 404 || posted.status === 405, `POST /pc/link: ${posted.status}`);
  assert.equal(await env.DB.prepare("SELECT 1 FROM pc_links WHERE code = ?").bind(sha(code)).first(), null);
  assert.equal((await call("POST", "/pc/link/redeem", { body: { code } })).status, 404);
  // the new file's own code is the PC's token, as the first file's was
  const got = await call("POST", "/pc/link/redeem", { body: { code: codeOf((await call("GET", "/pc/setup.cmd", { as: 1 })).text) } });
  assert.equal((await verify(got.json.token, SECRET)).sub, "1");
});

test("the first script is public and holds no secret", async () => {
  const b = await call("GET", "/pc/boot.ps1");
  assert.equal(b.status, 200);
  assert.match(b.headers.get("Content-Type"), /^text\/plain/);
  assert.match(b.text, /\/pc\/link\/redeem/);
  assert.doesNotMatch(b.text, /pc\/link\?code=/); // it never makes a code of its own for somebody to approve
  assert.match(b.text, /deploy\\install-pc\.ps1/);
  assert.doesNotMatch(b.text, /test-gemini-key|test-pixabay-key|test-secret/);
  assert.ok(!b.text.includes("`")); // it is a JS template: a PowerShell backtick would end it
});

test("what a PC is handed: its user's own clients and the operator's keys; nothing for a user with no client", async () => {
  const pc = async (id) => (await call("POST", "/pc/link/redeem", { body: { code: codeOf((await call("GET", "/pc/setup.cmd", { as: id })).text) } })).json.token;
  const alice = await call("GET", "/api/pc/state", { token: await pc(1) });
  assert.deepEqual(alice.json, { bundle: null, clients: ["rosa"], keys: { GEMINI_API_KEY: "test-gemini-key", PIXABAY_KEY: "test-pixabay-key" } });
  assert.deepEqual((await call("GET", "/api/pc/state", { token: await pc(2) })).json, { bundle: null, clients: [], keys: {} });
  // an admin manages every client, but the PC holds what its user is a member of
  const root = (await call("GET", "/api/pc/state", { token: await pc(3) })).json;
  assert.deepEqual(root.clients, []);
  assert.equal(root.keys.PIXABAY_KEY, "test-pixabay-key");
  assert.equal((await call("GET", "/api/pc/state")).status, 401);
  assert.equal((await call("GET", "/api/pc/state", { as: 1 })).status, 401); // the API takes the header, never the cookie
});

test("the bundle: an admin puts it, a PC fetches what was put, the daily sweep keeps it", async () => {
  const zip = Buffer.from("PK\x03\x04 not really a zip, but bytes");
  const alice = await session(1);
  const root = await session(3);
  assert.equal((await call("GET", "/api/pc/bundle", { token: alice })).status, 404);
  const put = (token, headers) => call("PUT", "/api/admin/pc/bundle", { token, raw: zip, headers });
  assert.equal((await put(alice, { "X-Version": "v1", "X-Sha256": sha(zip) })).status, 403);
  assert.equal((await put(root, { "X-Version": "v1", "X-Sha256": "0".repeat(64) })).status, 400); // not the file it names
  assert.equal((await put(root, { "X-Version": "v 1", "X-Sha256": sha(zip) })).status, 400);
  const ok = await put(root, { "X-Version": "2026-12-16.abc1234", "X-Sha256": sha(zip) });
  assert.deepEqual(ok.json, { version: "2026-12-16.abc1234", sha: sha(zip), size: zip.length });
  assert.deepEqual((await call("GET", "/api/pc/state", { token: alice })).json.bundle, ok.json);
  const got = await call("GET", "/api/pc/bundle", { token: alice });
  assert.equal(got.status, 200);
  assert.ok(got.bytes.equals(zip));
  assert.equal(got.headers.get("X-Sha256"), sha(zip));
  assert.equal((await call("GET", "/api/pc/bundle")).status, 401);
  const swept = await sweep(env, Date.now() + 3 * 24 * 3600 * 1000);
  assert.ok(!swept.deleted.includes(BUNDLE_KEY));
  assert.ok(await env.MEDIA.head(BUNDLE_KEY));
});

test("the Account page: Connect this PC, the old token link for a Linux PC, and each PC's state", async () => {
  await env.DB.prepare("DELETE FROM hosts").run();
  const none = await call("GET", "/account", { as: 1 });
  assert.match(none.text, /<a class='btn pri' id=pcget href='\/pc\/setup\.cmd' download='Tachyon-Setup\.cmd'>/);
  assert.match(none.text, /Connect this PC/);
  assert.match(none.text, /href='\/login\?pc=1'/);
  assert.match(none.text, /No PC connected yet\./);
  const token = await session(1);
  const now = Date.now();
  await call("POST", "/api/hosts", { token, body: { id: "new-pc", name: "NEW-PC", clients: [], caps: [] } });
  await call("POST", "/api/hosts", { token, body: { id: "work-pc", name: "WORK-PC", clients: ["rosa"], caps: ["claude", "render"] } });
  await call("POST", "/api/hosts", { token, body: { id: "old-pc", name: "OLD-PC", clients: ["rosa"], caps: ["claude"] } });
  await env.DB.prepare("UPDATE hosts SET last_seen = ? WHERE id = 'old-pc'").bind(now - 3 * 3600 * 1000).run();
  const list = await call("GET", "/account/pcs", { as: 1 });
  assert.equal(list.status, 200);
  assert.match(list.text, /^<ul class=accts id=pcs>/);
  assert.match(list.text, /<b>NEW-PC<\/b><small><i class=no>Setting up<\/i>/);
  assert.match(list.text, /<b>WORK-PC<\/b><small><i class=ok>Ready<\/i> · makes the videos of Rosa<\/small>/);
  assert.match(list.text, /<b>OLD-PC<\/b><small><i class=bad>Not answering<\/i> · last seen 3 h ago<\/small>/);
  await env.DB.prepare("UPDATE hosts SET last_seen = ? WHERE id = 'new-pc'").bind(now - 2 * 3600 * 1000).run();
  assert.match((await call("GET", "/account/pcs", { as: 1 })).text, /<b>NEW-PC<\/b><small><i class=bad>Setup did not finish<\/i>/);
  // another user's PCs are not this one's
  assert.match((await call("GET", "/account/pcs", { as: 2 })).text, /No PC connected yet\./);
  assert.match((await call("GET", "/account", { as: 1 })).text, /<b>WORK-PC<\/b>/);
});

test("the code is a member's or an admin's to fetch; a code that did its job goes with the next file", async () => {
  // bob can sign in but works for no client: the private code is not his to download
  assert.equal((await call("GET", "/api/pc/bundle", { token: await session(2) })).status, 403);
  assert.equal((await call("GET", "/api/pc/bundle", { token: await session(1) })).status, 200);
  assert.equal((await call("GET", "/api/pc/bundle", { token: await session(3) })).status, 200);
  const code = codeOf((await call("GET", "/pc/setup.cmd", { as: 1 })).text);
  assert.equal((await call("POST", "/pc/link/redeem", { body: { code } })).status, 200);
  assert.ok(await env.DB.prepare("SELECT 1 FROM pc_links WHERE code = ? AND used_at IS NOT NULL").bind(sha(code)).first());
  await call("GET", "/pc/setup.cmd", { as: 1 });
  assert.equal(await env.DB.prepare("SELECT 1 FROM pc_links WHERE code = ?").bind(sha(code)).first(), null);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM pc_links WHERE used_at IS NOT NULL").first()).n, 0);
});

test("an account in no client yet: the setup says so, not that the download failed", async () => {
  const boot = (await call("GET", "/pc/boot.ps1")).text;
  assert.match(boot, /StatusCode -eq 403\) \{ throw "Your Tachyon account is not part of a client yet/);
  assert.ok(!boot.includes("`"));
});
