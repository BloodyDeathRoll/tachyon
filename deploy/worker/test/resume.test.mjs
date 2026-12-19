// Anything Claude's usage limit stops mid-creation goes on by itself when the limit renews (#162):
// a video, an edit, the same job queued again once, after the reset (src/jobs.ts resumeStopped).
// Never a deleted video, never one a newer job was asked for since, never a stop that was not the limit.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { OPS, setState } from "../src/db.ts";
import { resumeStopped } from "../src/jobs.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const ctx = () => ({ env, client: "rosa", by: 1, now: Date.now() });
const SAID = "You've hit your 5-hour limit · resets 3:30am (Asia/Jerusalem)";
const limitText = (resume) => JSON.stringify(`exit 1: manual produce failed: Claude limit reached: ${SAID}\nResume at: ${new Date(resume).toISOString()}\n`);
const argv = (kind, slot) => (kind === "revise" ? ["spine.revise", "run", "rosa", slot] : ["spine.manual", "produce", "rosa", slot]);

async function stopped(kind, slot, result) {
  const payload = JSON.stringify({ argv: argv(kind, slot), prompt: "an idea" });
  return (await env.DB.prepare("INSERT INTO jobs (kind, client, slot_id, payload, state, result, by, created_at, updated_at) VALUES (?, 'rosa', ?, ?, 'failed', ?, 1, ?, ?)")
    .bind(kind, slot, payload, result, Date.now(), Date.now()).run()).meta.last_row_id;
}
const jobsOf = async (slot) => (await env.DB.prepare("SELECT id, kind, state, payload FROM jobs WHERE slot_id = ? ORDER BY id").bind(slot).all()).results;

before(async () => {
  ({ mf, env } = await start());
  for (const slot of ["2037-w01-01", "2037-w01-02", "2037-w01-03", "2037-w01-04", "2037-w01-05"]) {
    await OPS.create_post(ctx(), { slot_id: slot, fields: {} });
    await setState(ctx(), slot, "BRIEFED", null, {});
  }
});
after(() => mf.dispose());

test("a video the limit stopped: nothing before the reset, then the same job once, and its page says it goes on by itself", async () => {
  const slot = "2037-w01-01";
  await stopped("produce", slot, limitText(Date.now() + 3600_000));
  assert.deepEqual(await resumeStopped(env.DB, Date.now()), []);   // the limit is still on
  const page = await mf.dispatchFetch(`http://t/rosa/v/${slot}`, { headers: { Cookie: `s=${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}` } });
  assert.match(await page.text(), /Re-run comes back at <time [^>]*>[^<]*<\/time>\. It goes on by itself then, from where it stopped: nothing to do\./);
  await env.DB.prepare("UPDATE jobs SET result = ? WHERE slot_id = ?").bind(limitText(Date.now() - 60_000), slot).run();   // the reset has come
  assert.deepEqual(await resumeStopped(env.DB, Date.now()), [`rosa produce ${slot}`]);
  assert.deepEqual(await resumeStopped(env.DB, Date.now()), []);   // once: the new job is the video's newest
  const [old, now] = await jobsOf(slot);
  assert.deepEqual([now.kind, now.state, now.payload], ["produce", "queued", old.payload]);   // the same job, the same prompt
});

test("an edit the limit stopped goes on too", async () => {
  const slot = "2037-w01-02";
  await stopped("revise", slot, limitText(Date.now() - 60_000));
  assert.deepEqual(await resumeStopped(env.DB, Date.now()), [`rosa revise ${slot}`]);
});

test("not a deleted video, not one asked for again since, not a stop that was not the limit", async () => {
  await stopped("produce", "2037-w01-03", limitText(Date.now() - 60_000));
  await env.DB.prepare("DELETE FROM posts WHERE slot_id = '2037-w01-03'").run();   // deleted
  await stopped("produce", "2037-w01-04", limitText(Date.now() - 60_000));
  await env.DB.prepare("INSERT INTO jobs (kind, client, slot_id, payload, state, created_at, updated_at) VALUES ('revise', 'rosa', '2037-w01-04', '{}', 'done', ?, ?)").bind(Date.now(), Date.now()).run();   // an edit since
  await stopped("produce", "2037-w01-05", JSON.stringify("exit 1: ffmpeg crashed"));
  assert.deepEqual(await resumeStopped(env.DB, Date.now()), []);
});
