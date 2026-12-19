// The Prepare popup's example instructions name no account (#183): every account sees the same
// neutral example, never another business's product.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mint } from "../src/session.ts";
import { nextWeek } from "../src/pages/overview.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const get = async (path, as) => (await mf.dispatchFetch(`http://t${path}`, { headers: { Cookie: `s=${await mint({ sub: String(as), exp: NOW + 3600_000, ep: 0 }, SECRET)}` } })).text();
const example = (html) => /name=instructions rows=6 placeholder='([^']*)'/.exec(html)?.[1];

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("INSERT INTO memberships (user, client) VALUES (2, 'acme')").run();
});
after(() => mf.dispose());

test("another account's Prepare popups, on its Overview and its calendar, never name Rosa", async () => {
  for (const path of ["/acme", `/acme/calendar?w=${nextWeek(Date.now())}`]) {
    const ex = example(await get(path, 2));
    assert.ok(ex, path);
    assert.doesNotMatch(ex, /rosa/i, path);
  }
});
