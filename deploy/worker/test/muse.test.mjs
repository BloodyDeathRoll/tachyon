// Muse's daily scripts (src/muse.ts): the client's key from the Settings page, then each script a
// new video on a Muse slot with its `produce` job, once, three a day.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
let key;

before(async () => {
  ({ mf, env } = await start());
});
after(() => mf.dispose());

const cookie = async (id) => `s=${await mint({ sub: String(id), exp: NOW + 3600_000, ep: 0 }, SECRET)}`;
const count = async (sql, ...args) => (await env.DB.prepare(sql).bind(...args).first()).n;

async function send(client, body, headers = { Authorization: `Bearer ${key}` }) {
  const res = await mf.dispatchFetch(`http://t/api/muse/${client}/scripts`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

async function makeKey(user = 1, client = "rosa") {
  const res = await mf.dispatchFetch(`http://t/${client}/muse-key`, { method: "POST", headers: { Cookie: await cookie(user) }, redirect: "manual" });
  const text = await res.text();
  return { status: res.status, text, key: /Bearer (tk_[0-9a-f]{64})/.exec(text)?.[1] };
}

const three = { brief: "Bali had the most saves this week.", opportunities: [{ title: "Uluwatu at dawn", script: "Open on the cliff. Say the swell is 6 ft at 14 s." }, { title: "Why 14 seconds matters", script: "Period over height." }, { script: "The channel at Padang." }] };

test("no key, a wrong key, a session token: 401, and nothing is made", async () => {
  assert.equal((await send("rosa", three, {})).status, 401);
  assert.equal((await send("rosa", three, { Authorization: "Bearer tk_nope" })).status, 401);
  assert.equal((await send("rosa", three, { Authorization: `Bearer ${(await cookie(1)).slice(2)}` })).status, 401);
  assert.equal((await send("nobody", three, { Authorization: "Bearer tk_nope" })).status, 401);
  assert.equal(await count("SELECT count(*) AS n FROM posts"), 0);
});

test("Settings makes the key and shows it once; the table holds its hash", async () => {
  const page = await (await mf.dispatchFetch("http://t/rosa/settings", { headers: { Cookie: await cookie(1) } })).text();
  assert.match(page, /<b>Muse<\/b>/);
  assert.match(page, /No key yet\./);
  assert.match(page, /10:30 UTC<\/time>, .*14:30 UTC<\/time>, .*22:30 UTC<\/time>/);
  const made = await makeKey();
  assert.equal(made.status, 200);
  assert.ok(made.key);
  assert.match(made.text, /POST http:\/\/t\/api\/muse\/rosa\/scripts/);
  key = made.key;
  const row = await env.DB.prepare("SELECT * FROM muse_keys WHERE client = 'rosa'").first();
  assert.match(row.hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(row).includes(key));
  assert.equal(row.created_by, 1);
  const again = await (await mf.dispatchFetch("http://t/rosa/settings", { headers: { Cookie: await cookie(1) } })).text();
  assert.doesNotMatch(again, /tk_/);
  assert.match(again, /Key made /);
  assert.equal((await makeKey(2)).status, 403); // bob is no member of rosa
});

test("three scripts: three videos on Muse's slots, each a produce job; sent again they are the same videos", async () => {
  const r = await send("rosa", three);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.videos.map((v) => v.status), ["queued", "queued", "queued"]);
  assert.deepEqual(r.body.videos.map((v) => v.title), ["Uluwatu at dawn", "Why 14 seconds matters", "Muse video"]);
  const ats = r.body.videos.map((v) => v.publish_at);
  assert.equal(new Set(ats).size, 3);
  for (const at of ats) {
    assert.ok(["10:30", "14:30", "22:30"].includes(at.slice(11, 16)), at);
    assert.ok(Date.parse(at) >= Date.now() + 2 * 3600_000 - 60_000, at);
  }
  assert.deepEqual([...ats].sort(), ats); // the next three, in order
  assert.ok(Date.parse(ats[2]) - Date.parse(ats[0]) < 36 * 3600_000);
  const v = r.body.videos[0];
  assert.equal(v.url, `http://t/rosa/v/${v.slot_id}`);
  const row = await env.DB.prepare("SELECT * FROM posts WHERE slot_id = ?").bind(v.slot_id).first();
  assert.equal(row.state, "BRIEFED");
  assert.equal(row.scheduled_at, v.publish_at);
  assert.equal(row.angle, "Uluwatu at dawn");
  assert.equal(row.engine, "html");
  const job = await env.DB.prepare("SELECT * FROM jobs WHERE kind = 'produce' AND slot_id = ?").bind(v.slot_id).first();
  const payload = JSON.parse(job.payload);
  assert.deepEqual(payload.argv, ["spine.manual", "produce", "rosa", v.slot_id]);
  assert.equal(payload.engine, "html");
  assert.match(payload.prompt, /^An idea for one video, from Muse/);
  assert.match(payload.prompt, /It is an idea, not an order/);
  assert.match(payload.prompt, /Title: Uluwatu at dawn\n\nOpen on the cliff\. Say the swell is 6 ft at 14 s\.\n\nFrom the same brief:\nBali had the most saves this week\./);
  assert.equal(job.by, null);
  assert.equal(job.state, "queued");
  const meta = JSON.parse((await env.DB.prepare("SELECT text FROM post_files WHERE slot_id = ? AND name = 'meta.json'").bind(v.slot_id).first()).text);
  assert.deepEqual(meta, { slot_id: v.slot_id, title: "Uluwatu at dawn", source: "prompt", plan: "manual", engine_choice: "html" });
  assert.ok((await env.DB.prepare("SELECT used_at FROM muse_keys WHERE client = 'rosa'").first()).used_at);
  // a Muse slot is none of the publishing slots: the calendar shows the video all the same
  const cal = await (await mf.dispatchFetch(`http://t/rosa/calendar?w=${v.slot_id.slice(0, 8).toUpperCase()}`, { headers: { Cookie: await cookie(1) } })).text();
  assert.ok(cal.includes(`/rosa/v/${v.slot_id}`));

  const again = await send("rosa", three, { "X-Tachyon-Key": key }); // the other header; whitespace does not make a new script
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.videos.map((x) => [x.status, x.slot_id, x.publish_at]), r.body.videos.map((x) => ["duplicate", x.slot_id, x.publish_at]));
  assert.equal((await send("rosa", { opportunities: [{ script: "  Period   over\nheight. " }] })).body.videos[0].status, "duplicate");
  assert.equal(await count("SELECT count(*) AS n FROM posts"), 3);
  assert.equal(await count("SELECT count(*) AS n FROM jobs"), 3);
});

test("a fourth script the same day is refused; a day later it is taken, past the slots in use", async () => {
  const more = { opportunities: [{ title: "A fourth", script: "One more idea." }] };
  const r = await send("rosa", more);
  assert.equal(r.status, 429);
  assert.equal(r.body.error, "limit");
  const mixed = await send("rosa", { opportunities: [three.opportunities[0], more.opportunities[0]] });
  assert.equal(mixed.status, 200);
  assert.deepEqual(mixed.body.videos.map((v) => v.status), ["duplicate", "refused"]);
  assert.equal(await count("SELECT count(*) AS n FROM posts"), 3);
  await env.DB.prepare("UPDATE muse_scripts SET created_at = created_at - 86400000").run();
  const taken = (await env.DB.prepare("SELECT scheduled_at FROM posts").all()).results.map((x) => x.scheduled_at);
  const next = await send("rosa", more);
  assert.equal(next.status, 200);
  assert.equal(next.body.videos[0].status, "queued");
  assert.ok(!taken.includes(next.body.videos[0].publish_at));
  assert.ok(next.body.videos[0].publish_at > taken.sort().at(-1));
});

test("a body that is not 1 to 3 scripts is a 400", async () => {
  const o = { script: "x" };
  for (const body of [{}, { opportunities: [] }, { opportunities: [o, o, o, o] }, { opportunities: [{}] }, { opportunities: [{ script: " " }] }, { opportunities: ["x"] }, { opportunities: [{ script: "x".repeat(6001) }] }, { opportunities: [o], brief: 5 }]) {
    assert.equal((await send("rosa", body)).status, 400, JSON.stringify(body).slice(0, 60));
  }
});

test("the client's own slots, a client still in setup, a new key in place of the old", async () => {
  await env.DB.prepare("UPDATE clients SET grants = ? WHERE id = 'acme'").bind(JSON.stringify({ muse_slots: ["03:15"] })).run();
  const acme = (await makeKey(3, "acme")).key;
  assert.equal((await send("acme", three)).status, 401); // rosa's key
  const r = await send("acme", { opportunities: [{ script: "x" }, { script: "y" }] }, { Authorization: `Bearer ${acme}` });
  assert.deepEqual(r.body.videos.map((v) => v.publish_at.slice(11, 16)), ["03:15", "03:15"]);
  assert.notEqual(r.body.videos[0].publish_at, r.body.videos[1].publish_at);
  await env.DB.prepare("UPDATE clients SET status = 'setup' WHERE id = 'acme'").run();
  assert.equal((await send("acme", { opportunities: [{ script: "z" }] }, { Authorization: `Bearer ${acme}` })).status, 409);
  const old = key;
  key = (await makeKey()).key;
  assert.notEqual(key, old);
  assert.equal((await send("rosa", three, { Authorization: `Bearer ${old}` })).status, 401);
  assert.equal((await send("rosa", three)).status, 200);
});
