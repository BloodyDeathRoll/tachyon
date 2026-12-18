// Submit means retry (src/requeue.ts): the member's lines for all three videos resolve the task and
// queue all three to be made, at once and once; a double submit, a refresh or a retry makes nothing
// twice; a video something else still holds waits, and the member is told which. Acceptance 5.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { blocker, raise } from "../src/blockers.ts";
import { OPS, setState } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
let lines;
const SLOTS = ["2035-w04-01", "2035-w04-02", "2035-w04-03"];
const ctx = () => ({ env, client: "rosa", by: 1, now: Date.now() });
const words = (n, w) => Array.from({ length: n }, () => "מילה").join(" ") + ` ${w}`;

async function call(method, path, form) {
  const headers = { Cookie: `s=${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}` };
  let body;
  if (form) {
    body = new URLSearchParams(form).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  const res = await mf.dispatchFetch(`http://t${path}`, { method, headers, body, redirect: "manual" });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

const produce = async () => (await env.DB.prepare("SELECT slot_id, payload, state FROM jobs WHERE kind = 'produce' AND client = 'rosa' ORDER BY id").all()).results;

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id = 'rosa'")
    .bind(JSON.stringify({ brand: "Rosa", cta: "Link in bio", destination: { kind: "link_in_bio" } })).run();
  for (const slot of [...SLOTS, "2035-w04-04"]) {
    await OPS.create_post(ctx(), { slot_id: slot, fields: {} });
    await setState(ctx(), slot, "BRIEFED", null, {});
    await OPS.set_files(ctx(), { slot_id: slot, files: { "meta.json": JSON.stringify({ title: slot }) } });
  }
  lines = (await raise(ctx(), {
    type: "missing_spoken_lines", scope: "batch", scope_key: "2035-W04", title: "Write the lines you say",
    videos: SLOTS.map((slot_id, i) => ({ slot_id, need: { must_say: [["שלום"], ["תקרה"], ["שעה"]][i], words: [20, 28] } })),
  })).id;
});
after(() => mf.dispose());

test("valid lines for all three: the task resolves, all three are made at once, once; the member is told", async () => {
  const page = (await call("GET", `/rosa/needs/${lines}`)).text;
  const key = /name=key value='([\w-]+)'/.exec(page)[1];
  const form = { key, [`l:${SLOTS[0]}`]: words(20, "שלום"), [`l:${SLOTS[1]}`]: words(20, "תקרה"), [`l:${SLOTS[2]}`]: words(20, "שעה") };
  const r = await call("POST", `/rosa/needs/${lines}`, form);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("Location"), "/rosa?got=3&making=3&waits=0#needs");
  assert.equal((await blocker(ctx(), lines)).status, "resolved");
  const jobs = await produce();
  assert.deepEqual(jobs.map((j) => [j.slot_id, j.state, JSON.parse(j.payload)]), SLOTS.map((s) => [s, "queued", { argv: ["spine.manual", "produce", "rosa", s], from_brief: true }]));
  // the same submission again (a double click), a refresh of the page, a retry: nothing more is made
  assert.equal((await call("POST", `/rosa/needs/${lines}`, form)).headers.get("Location"), `/rosa/needs/${lines}`);
  const fresh = /name=key value='([\w-]+)'/.exec((await call("GET", `/rosa/needs/${lines}`)).text);
  assert.equal(fresh, null);   // the task is done: no form to send again
  assert.equal((await call("POST", `/rosa/needs/${lines}`, { ...form, key: "another-key-1234" })).status, 303);
  assert.equal((await produce()).length, 3);
  const ov = (await call("GET", "/rosa?got=3&making=3&waits=0")).text;
  assert.match(ov, /<b>Got it<\/b>3 videos answered\. 3 videos are being made now: each comes to Needs approval when it is ready\./);
  assert.equal((await OPS.posts(ctx(), {})).filter((p) => SLOTS.includes(p.slot_id)).length, 3);
  assert.match(ov, /In production/);   // each video now reads as being made
});

test("a video another task still holds waits, and the member is told for what", async () => {
  const slot = "2035-w04-04";
  const said = (await raise(ctx(), { type: "missing_spoken_lines", scope: "video", scope_key: slot, title: "Write the lines you say", videos: [{ slot_id: slot, need: { must_say: ["x"] } }] })).id;
  await raise(ctx(), { type: "missing_brand_asset", scope: "account", title: "Upload your logo", videos: [slot] });
  const r = await call("POST", `/rosa/needs/${said}`, { key: "k-video-four-1", [`l:${slot}`]: "the x line" });
  assert.equal(r.headers.get("Location"), "/rosa?got=1&making=0&waits=1&for=Upload+your+logo#needs");
  assert.equal((await produce()).filter((j) => j.slot_id === slot).length, 0);
  assert.match((await call("GET", r.headers.get("Location"))).text, /1 video answered\. 1 video still waits for: Upload your logo\./);
});
