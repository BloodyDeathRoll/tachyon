// The month calendar's dots: one colour per meaning (operator, 2026-12-19). Green live, amber being
// made, blue approved and waiting for its time, red failed, purple needs the member.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { OPS } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const ctx = () => ({ env, client: "rosa", by: 1, now: Date.now() });
const soon = (h) => new Date(Date.now() + h * 3600_000).toISOString().slice(0, 19) + "+00:00";

before(async () => {
  ({ mf, env } = await start());
  for (const [slot, state] of [["2038-w01-01", "NEEDS_APPROVAL"], ["2038-w01-02", "BRIEFED"], ["2038-w01-03", "QUEUED"]]) {
    await OPS.create_post(ctx(), { slot_id: slot, fields: {} });
    await env.DB.prepare("UPDATE posts SET state = ?, scheduled_at = ?, r2_key = ? WHERE slot_id = ?").bind(state, soon(Number(slot.slice(-1))), `rosa/${slot}/v.mp4`, slot).run();   // a made video: its file is in
  }
  await env.DB.prepare("INSERT INTO jobs (kind, client, slot_id, payload, state, result, created_at, updated_at) VALUES ('produce', 'rosa', '2038-w01-02', '{}', 'failed', '\"exit 1: boom\"', ?, ?)").bind(Date.now(), Date.now()).run();
});
after(() => mf.dispose());

test("a failed video has a red dot, one that needs the member a purple one; each colour means one thing", async () => {
  const res = await mf.dispatchFetch("http://t/rosa/calendar?view=month", { headers: { Cookie: `s=${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}` } });
  const page = await res.text();
  const dot = (slot) => new RegExp(`href='/rosa/v/${slot}'(?:(?!</a>).)*<span class='mdot ([a-z]+)'></span>`, "s").exec(page)?.[1];
  assert.deepEqual(["2038-w01-01", "2038-w01-02", "2038-w01-03"].map(dot), ["need", "fail", "sched"]);
  assert.match(page, /\.mdot\.need\{background:#8B5CF6\}\.mdot\.fail\{background:#E5484D\}/);   // purple, red: not the live green
});
