// A video planned before the tasks existed (src/card.ts holdForCard, src/cron.ts cardTasks): an
// account with no whole closing card has its task without anyone opening a page, and the task holds
// every video of the account that is planned and not made. Such a video waits on the member
// instead of reading "Failed", and saving the card makes it, once. An account with a whole card is
// left alone.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { blockers, waitingSlots } from "../src/blockers.ts";
import { holdForCard } from "../src/card.ts";
import { CARD_MINUTE, cardTasks, tick } from "../src/cron.ts";
import { OPS, setState } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const OLD = ["2034-w03-01", "2034-w03-02", "2034-w03-03"];   // planned, and their making failed, before the tasks existed
const MADE = "2034-w03-04";
const ctx = (client = "rosa") => ({ env, client, by: null, now: Date.now() });
const cookie = async () => `s=${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}`;
const get = async (path) => (await mf.dispatchFetch(`http://t${path}`, { headers: { Cookie: await cookie() }, redirect: "manual" })).text();
const clients = async () => (await env.DB.prepare("SELECT * FROM clients ORDER BY id").all()).results;
const count = async (sql, ...args) => (await env.DB.prepare(sql).bind(...args).first()).n;
const cardTask = async (client = "rosa") => (await blockers(ctx(client), "all")).filter((b) => b.type === "missing_closing_card");
const noFetch = async () => assert.fail("the look for a closing card calls nobody");

async function planned(slot, client = "rosa") {
  await OPS.create_post(ctx(client), { slot_id: slot, fields: { scheduled_at: "2034-01-16T06:30:00+00:00" } });
  await setState(ctx(client), slot, "BRIEFED", null, {});
  await setState(ctx(client), slot, "SCRIPTED", null, {});
  await OPS.set_files(ctx(client), { slot_id: slot, files: { "meta.json": JSON.stringify({ title: `Video ${slot}` }) } });
}

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("UPDATE clients SET status = 'active', publisher = 'worker'").run();
  await env.DB.prepare("UPDATE clients SET grants = ? WHERE id = 'acme'").bind(JSON.stringify({ closing_card: { brand: "Acme", cta: "Link in bio", destination: { kind: "link_in_bio" } } })).run();
  for (const slot of OLD) {
    await planned(slot);
    await env.DB.prepare("INSERT INTO jobs (kind, client, slot_id, payload, state, result, created_at, updated_at) VALUES ('produce', 'rosa', ?, ?, 'failed', ?, ?, ?)")
      .bind(slot, JSON.stringify({ argv: ["spine.manual", "produce", "rosa", slot], from_brief: true }), JSON.stringify("exit 1: manual produce failed: HTTP Error 503: Service Unavailable\n"), NOW, NOW).run();
  }
  await planned(MADE);
  for (const s of ["RENDERED", "QA", "NEEDS_APPROVAL"]) await setState(ctx(), MADE, s, null, {});
  await planned("2034-w03-09", "acme");   // an account with a whole card
});
after(() => mf.dispose());

test("no page opened: the account has its task, and it holds every planned video that is not made", async () => {
  assert.equal((await cardTask()).length, 0);
  assert.deepEqual(await cardTasks(env, await clients(), Date.now()), ["rosa: 3"]);
  const [task] = await cardTask();
  assert.deepEqual([task.scope, task.status, task.assignee, task.title], ["account", "open", "member", "Define your closing card"]);
  assert.deepEqual(task.videos.map((v) => v.slot_id), OLD);   // not the one that is made
  assert.deepEqual([...(await waitingSlots(ctx()))].sort(), OLD);
  assert.equal((await cardTask("acme")).length, 0);   // a whole card: nothing is asked
  assert.equal(await count("SELECT COUNT(*) AS n FROM blocker_videos WHERE client = 'acme'"), 0);
});

test("such a video waits on the member: Needs you lists it, and it does not read Failed", async () => {
  const ov = await get("/rosa");
  assert.match(ov, /3 videos need you — 1 thing to fix/);
  assert.match(ov, /Define closing card/);
  for (const slot of OLD) {
    assert.match(ov, new RegExp(`<a class=vid data-cls='need' href='/rosa/v/${slot}'>(?:(?!</a>).)*<span class='tag need wait'>Waiting on you</span>`, "s"));
    const page = await get(`/rosa/v/${slot}`);
    assert.match(page, /<span class='tag need wait'>Waiting on you<\/span>/);
    assert.doesNotMatch(page, /<span class='tag need fail'>Failed<\/span>/);
  }
  assert.doesNotMatch(ov, new RegExp(`href='/rosa/v/${MADE}'>(?:(?!</a>).)*Waiting on you`, "s"));
});

test("asked again: nothing is written; a video planned later joins the same task", async () => {
  const events = () => count("SELECT COUNT(*) AS n FROM blocker_events WHERE client = 'rosa'");
  const was = await events();
  assert.deepEqual(await cardTasks(env, await clients(), Date.now()), []);
  assert.deepEqual(await holdForCard(ctx(), {}), []);
  assert.equal(await events(), was);
  await planned("2034-w03-05");
  assert.deepEqual(await holdForCard(ctx(), {}), ["2034-w03-05"]);
  const tasks = await cardTask();
  assert.equal(tasks.length, 1);   // the task that is open took it
  assert.deepEqual(tasks[0].videos.map((v) => v.slot_id), [...OLD, "2034-w03-05"]);
  await env.DB.prepare("DELETE FROM blocker_videos WHERE client = 'rosa' AND slot_id = '2034-w03-05'").run();
  await env.DB.prepare("DELETE FROM posts WHERE client = 'rosa' AND slot_id = '2034-w03-05'").run();
});

test("an account still being set up is left to its own Overview; grants nobody can read are no card", async () => {
  const acme = (grants, status) => env.DB.prepare("UPDATE clients SET grants = ?, status = ? WHERE id = 'acme'").bind(grants, status).run();
  const whole = (await env.DB.prepare("SELECT grants FROM clients WHERE id = 'acme'").first()).grants;
  await acme("{}", "setup");   // no card, and not active yet
  assert.deepEqual(await cardTasks(env, await clients(), Date.now()), []);
  assert.equal((await cardTask("acme")).length, 0);
  await acme("{not json", "active");
  assert.deepEqual(await cardTasks(env, await clients(), Date.now()), ["acme: 1"]);
  assert.deepEqual((await cardTask("acme"))[0].videos.map((v) => v.slot_id), ["2034-w03-09"]);
  for (const t of ["blocker_videos", "blocker_events", "blockers"]) await env.DB.prepare(`DELETE FROM ${t} WHERE client = 'acme'`).run();
  await acme(whole, "active");
});

test("the cron looks once an hour, at its minute", async () => {
  await planned("2034-w03-06");
  const at = new Date(NOW);
  at.setUTCMinutes(CARD_MINUTE, 0, 0);
  await env.DB.prepare("UPDATE clients SET publisher = 'local' WHERE id = 'acme'").run();   // this test is not about publishing
  const off = await tick(env, at.getTime() - 60_000, noFetch);
  assert.equal(off.cards, undefined);
  const on = await tick(env, at.getTime(), noFetch);
  assert.deepEqual(on.cards, ["rosa: 1"]);
  assert.ok((await waitingSlots(ctx())).has("2034-w03-06"));
  await env.DB.prepare("DELETE FROM blocker_videos WHERE client = 'rosa' AND slot_id = '2034-w03-06'").run();
  await env.DB.prepare("DELETE FROM posts WHERE client = 'rosa' AND slot_id = '2034-w03-06'").run();
});

test("the member saves the card: the videos it held are queued to be made, once", async () => {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ brand: "COACH & CO", cta: "Book a strategy call", kind: "link_in_bio", value: "", handle: "@coach.co", colors_pref: "none", font_pref: "none", back: "needs" })) fd.append(k, v);
  const multipart = new Request("http://x", { method: "POST", body: fd });
  const body = new Uint8Array(await multipart.arrayBuffer());
  const save = () => mf.dispatchFetch("http://t/rosa/settings/brand", { method: "POST", headers: { Cookie: `s=${cookieValue}`, "Content-Type": multipart.headers.get("Content-Type"), "Content-Length": String(body.length) }, body, redirect: "manual" });
  const cookieValue = await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET);
  const r = await save();
  assert.deepEqual([r.status, r.headers.get("Location")], [303, "/rosa?got=3&making=3&waits=0#needs"]);
  const queued = () => count("SELECT COUNT(*) AS n FROM jobs WHERE client = 'rosa' AND kind = 'produce' AND state = 'queued'");
  assert.equal(await queued(), 3);
  const jobs = (await env.DB.prepare("SELECT slot_id, payload FROM jobs WHERE client = 'rosa' AND kind = 'produce' AND state = 'queued' ORDER BY slot_id").all()).results;
  assert.deepEqual(jobs.map((j) => [j.slot_id, JSON.parse(j.payload).argv.join(" ")]), OLD.map((s) => [s, `spine.manual produce rosa ${s}`]));
  assert.equal((await cardTask())[0].status, "resolved");
  assert.equal((await waitingSlots(ctx())).size, 0);
  await save();   // sent twice: nothing is made twice
  assert.equal(await queued(), 3);
  // the card is whole now: a video planned from here on is not held, and nothing is asked
  await planned("2034-w03-07");
  assert.deepEqual(await cardTasks(env, await clients(), Date.now()), []);
  assert.equal((await cardTask()).filter((b) => b.status !== "resolved").length, 0);
});
