// What a week will wait for, said when it is scheduled (#142): the account's own open tasks (the
// closing card, where it leads, the logo) on the Next week card, in its Prepare popup and in the
// calendar's, each a link to its task. A video's spoken lines are asked for when its plan is checked.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { raise } from "../src/blockers.ts";
import { OPS } from "../src/db.ts";
import { nextWeek } from "../src/pages/overview.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const ctx = (client = "acme") => ({ env, client, by: null, now: Date.now() });
async function get(path, as = 2) {
  const res = await mf.dispatchFetch(`http://t${path}`, { headers: { Cookie: `s=${await mint({ sub: String(as), exp: NOW + 3600_000, ep: 0 }, SECRET)}` }, redirect: "manual" });
  return res.text();
}
const week = (html) => /<section class=card><div class=row><h2>Next week<\/h2>[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("INSERT INTO memberships (user, client) VALUES (2, 'acme')").run();
});
after(() => mf.dispose());

test("an account with a whole card: nothing to wait for", async () => {
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id = 'acme'")
    .bind(JSON.stringify({ brand: "Acme", cta: "Hi", destination: { kind: "link_in_bio" } })).run();
  const w = week(await get("/acme"));
  assert.match(w, /Prepare next week/);
  assert.doesNotMatch(w, /will wait for/);
});

test("no card: the week card and its Prepare popup say the week will wait for it, with a link to the task", async () => {
  await env.DB.prepare("UPDATE clients SET grants = json_remove(grants, '$.closing_card') WHERE id = 'acme'").run();
  await get("/acme");   // the Overview raises the card's task (src/card.ts ensureCardTask)
  const t = (await env.DB.prepare("SELECT id FROM blockers WHERE client = 'acme' AND type = 'missing_closing_card'").first()).id;
  const w = week(await get("/acme"));
  assert.equal(w.match(/This week&#39;s videos will wait for:<\/b> <a class=lnk href='\/acme\/needs\/\d+'>Define your closing card<\/a>/g)?.length, 2);   // on the card, and in the popup
  assert.ok(w.includes(`/acme/needs/${t}`));
  const cal = await get(`/acme/calendar?w=${nextWeek(Date.now())}`);   // next week's page, where it is prepared
  assert.match(cal, /will wait for:<\/b> <a class=lnk href='\/acme\/needs\/\d+'>Define your closing card<\/a>/);
});

test("only the account's own tasks, the member's to do: not a video's lines, not a fix of ours, not another account's", async () => {
  await OPS.create_post(ctx(), { slot_id: "2041-w01-01", fields: {} });
  await OPS.create_post(ctx("rosa"), { slot_id: "2041-w01-02", fields: {} });
  await raise(ctx(), { type: "missing_spoken_lines", scope: "video", scope_key: "2041-w01-01", title: "Write the lines you say", videos: ["2041-w01-01"] }, "system");
  await raise(ctx(), { type: "system_fix", scope: "account", scope_key: "ai-label", title: "Instagram AI label", assignee: "operator", videos: ["2041-w01-01"] }, "system");
  await raise(ctx("rosa"), { type: "missing_link_or_destination", scope: "account", title: "Say where your call to action leads", videos: ["2041-w01-02"] }, "system");
  const w = week(await get("/acme"));
  assert.doesNotMatch(w, /Write the lines you say|Instagram AI label|Say where your call to action leads/);
  const cal = await get(`/acme/calendar?w=${nextWeek(Date.now())}`);
  assert.match(cal, /will wait for:/);   // the card's task is still there
  assert.doesNotMatch(cal, /will wait for:[^<]*<\/b>[^]*?(Write the lines you say|Instagram AI label|Say where your call to action leads)<\/a>/);
});
