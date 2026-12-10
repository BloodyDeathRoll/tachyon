// The PC that makes the videos, as the dashboard depends on it: its own token outlives the
// dashboard's Sign out (src/index.ts current), and a PC that stopped answering is said at the top
// of every page of its client and at the button that queued the work (src/jobs.ts pcDown).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { OPS, setState } from "../src/db.ts";
import { HOST_GONE_MS } from "../src/jobs.ts";
import { mint, SESSION_TTL_MS, verify } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;

before(async () => {
  ({ mf, env } = await start());
});
after(() => mf.dispose());

// a session as a sign-in today mints it: one that says it was minted before PC tokens existed is the next test's
const session = (id, ep = 0) => mint({ sub: String(id), exp: NOW + SESSION_TTL_MS, ep }, SECRET);

async function api(method, path, token, body) {
  const res = await mf.dispatchFetch(`http://t${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

async function page(path, token) {
  const res = await mf.dispatchFetch(`http://t${path}`, { headers: { Cookie: `s=${token}` }, redirect: "manual" });
  return { status: res.status, text: await res.text() };
}

const seen = (ms) => env.DB.prepare("UPDATE hosts SET last_seen = ? WHERE id = 'pc-a'").bind(ms).run();

test("a PC's own token outlives the dashboard's Sign out; a browser cannot ride on it", async () => {
  const s = await session(1);
  assert.equal((await api("POST", "/api/hosts/token", s, { host: "pc-a" })).status, 404); // not a registered PC of this user
  assert.equal((await api("POST", "/api/hosts", s, { id: "pc-a", name: "Alice's PC", clients: ["rosa"], caps: ["render"] })).status, 200);
  const got = await api("POST", "/api/hosts/token", s, { host: "pc-a" });
  assert.equal(got.status, 200);
  const pc = got.data.token;
  const said = await verify(pc, SECRET);
  assert.equal(said.k, "h");
  assert.ok(said.exp - Date.now() > SESSION_TTL_MS - 60_000);

  assert.equal((await api("POST", "/auth/logout", s)).status, 200);
  assert.equal((await api("GET", "/api/jobs/next?host=pc-a", s)).status, 401); // the session is over
  assert.equal((await api("GET", "/api/jobs/next?host=pc-a", pc)).status, 204); // the PC still asks for work
  assert.equal((await api("POST", "/api/hosts/token", pc, { host: "pc-a" })).status, 200); // and renews its own token
  assert.equal((await page("/rosa", pc)).status, 302); // as a cookie it is no session: to the sign-in page
  assert.equal((await api("GET", "/me", pc)).status, 401); // nor off the API

  await env.DB.prepare("UPDATE users SET host_epoch = host_epoch + 1 WHERE id = 1").run();
  assert.equal((await api("GET", "/api/jobs/next?host=pc-a", pc)).status, 401); // the PCs' own epoch ends it
  await env.DB.prepare("UPDATE users SET host_epoch = 0, session_epoch = 0 WHERE id = 1").run();
});

// a session token saved on a PC before PC tokens existed. Once the last of them has run out
// (180 days on) no such token can be made: the rule in current() can go, and this test with it
test("a PC signed in before PC tokens existed still registers and swaps its session token for its own", { skip: Date.now() > Date.UTC(2026, 10, 25) + SESSION_TTL_MS - 3600_000 }, async () => {
  const old = await mint({ sub: "1", exp: Date.UTC(2026, 10, 25) + SESSION_TTL_MS, ep: 1 }, SECRET); // minted 2026-11-25
  const late = await mint({ sub: "1", exp: Date.UTC(2026, 10, 27) + SESSION_TTL_MS, ep: 1 }, SECRET); // minted 2026-11-27
  await env.DB.prepare("UPDATE users SET host_epoch = 1, session_epoch = 2 WHERE id = 1").run(); // signed out since
  assert.equal((await api("POST", "/api/hosts", old, { id: "pc-a", name: "Alice's PC", clients: ["rosa"], caps: ["render"] })).status, 200);
  const own = await api("POST", "/api/hosts/token", old, { host: "pc-a" });
  assert.equal(own.status, 200);
  assert.equal((await api("GET", "/api/jobs/next?host=pc-a", own.data.token)).status, 204); // its own token does the work
  assert.equal((await api("GET", "/api/jobs/next?host=pc-a", old)).status, 401); // the session token itself does nothing more
  assert.equal((await api("GET", "/me", old)).status, 401);
  assert.equal((await page("/rosa", old)).status, 302); // and is no browser session
  assert.equal((await api("POST", "/api/hosts/token", late, { host: "pc-a" })).status, 401); // a session minted since is only a session
  await env.DB.prepare("UPDATE users SET host_epoch = 0, session_epoch = 0 WHERE id = 1").run();
});

test("a PC that stopped answering is said on every page of its client, and at the button that waits for it", async () => {
  const s = await session(1);
  const c = { env, client: "rosa", by: 1, now: Date.now() };
  await OPS.create_post(c, { slot_id: "w1", fields: {} });
  for (const st of ["BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL"]) await setState(c, "w1", st, null, {});
  await OPS.set_files(c, { slot_id: "w1", files: { "meta.json": JSON.stringify({ title: "Wide one" }) } });

  await seen(Date.now());
  for (const path of ["/rosa", "/rosa/v/w1", "/rosa/calendar", "/rosa/settings"]) {
    assert.doesNotMatch((await page(path, s)).text, /is not answering/, path);
  }

  // silent, nothing asked for yet: said before a button is clicked
  await seen(Date.now() - HOST_GONE_MS - 60_000);
  let v = (await page("/rosa/v/w1", s)).text;
  assert.match(v, /<div class='banner stop' role=alert><span>The PC that makes the videos \(Alice&#39;s PC\) is not answering: last heard from 6 min ago, <time /);
  assert.match(v, /Nothing can be made until it answers\./);

  // Generate new version on a silent PC: the job waits, and the page says on what
  const form = await mf.dispatchFetch("http://t/rosa/v/w1/formats", {
    method: "POST", redirect: "manual", body: "r=16x9",
    headers: { Cookie: `s=${s}`, "Content-Type": "application/x-www-form-urlencoded" },
  });
  assert.equal(form.status, 303);
  v = (await page("/rosa/v/w1", s)).text;
  assert.match(v, /<span class='tag need fail'>Waiting: the PC is not answering<\/span>/);
  assert.doesNotMatch(v, /Waiting to make/);
  for (const path of ["/rosa", "/rosa/v/w1", "/rosa/calendar", "/rosa/settings"]) {
    assert.match((await page(path, s)).text, /is not answering: .*1 job is waiting and starts by itself when it answers\./, path);
  }
  assert.doesNotMatch((await page("/account", s)).text, /is not answering/); // not a page of the client

  // the PC is back: its poll says so, takes the job, and its heartbeats keep saying so through a long job
  const pc = (await api("POST", "/api/hosts/token", s, { host: "pc-a" })).data.token;
  const job = await api("GET", "/api/jobs/next?host=pc-a", pc);
  assert.equal(job.data.kind, "formats");
  v = (await page("/rosa/v/w1", s)).text;
  assert.doesNotMatch(v, /is not answering/);
  assert.match(v, /<span class='tag gen'>Generating …<\/span>/);
  await seen(Date.now() - HOST_GONE_MS - 60_000);
  assert.equal((await api("POST", `/api/jobs/${job.data.id}/heartbeat`, pc, { host: "pc-a" })).status, 200);
  assert.doesNotMatch((await page("/rosa/v/w1", s)).text, /is not answering/);
  assert.equal((await api("POST", `/api/jobs/${job.data.id}/done`, pc, { host: "pc-a", result: {} })).status, 200);
});

test("work asked for with no PC holding the client's files says so", async () => {
  const s = await session(1);
  await env.DB.prepare("DELETE FROM hosts").run();
  assert.doesNotMatch((await page("/rosa", s)).text, /No PC holds/); // nothing waits: nothing to say
  await env.DB.prepare("INSERT INTO jobs (kind, client, slot_id, payload, created_at, updated_at) VALUES ('formats', 'rosa', 'w1', '{}', ?1, ?1)").bind(Date.now()).run();
  const v = (await page("/rosa/v/w1", s)).text;
  assert.match(v, /No PC holds Rosa's files, so nothing is being made\. 1 job is waiting and starts by itself when one signs in\./);
  assert.match(v, /<span class='tag need fail'>Waiting: no PC holds the files<\/span>/);
});
