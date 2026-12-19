// A video's caption ends on the card the video ends on (operator, 2026-12-19): changing the video's
// own call to action or where it leads, or going back to the account's, has a PC rewrite the
// caption's call to action (spine.caption cta). A new name only, or no caption yet: nothing to do.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { OPS, setState } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const ctx = () => ({ env, client: "rosa", by: 1, now: Date.now() });
const jobs = async (slot) => (await env.DB.prepare("SELECT kind, payload FROM jobs WHERE slot_id = ? ORDER BY id").bind(slot).all()).results;

async function card(slot, fields) {
  const res = await mf.dispatchFetch(`http://t/rosa/v/${slot}/card`, {
    method: "POST", redirect: "manual", body: new URLSearchParams(fields).toString(),
    headers: { Cookie: `s=${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}`, "Content-Type": "application/x-www-form-urlencoded" },
  });
  return res.status;
}

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id = 'rosa'")
    .bind(JSON.stringify({ brand: "Rosa", cta: "Link in bio", destination: { kind: "link_in_bio" } })).run();
  for (const [slot, caption] of [["2039-w01-01", "Hook.\n\nrosa.surf, link in bio.\n.\n.\n.\n#a #b #c\n"], ["2039-w01-02", ""]]) {
    await OPS.create_post(ctx(), { slot_id: slot, fields: {} });
    await setState(ctx(), slot, "BRIEFED", null, {});
    await OPS.set_files(ctx(), { slot_id: slot, files: { "meta.json": JSON.stringify({ title: slot }), ...(caption ? { "caption.txt": caption } : {}) } });
  }
});
after(() => mf.dispose());

test("the video's own call to action, and back to the account's: each time its caption follows; a new name only does not", async () => {
  const slot = "2039-w01-01";
  assert.equal(await card(slot, { brand: "Rosa Kids", cta: "Link in bio", kind: "link_in_bio", handle: "" }), 303);   // a new name, the line and the link as the account's
  assert.deepEqual(await jobs(slot), []);
  assert.equal(await card(slot, { brand: "Rosa", cta: "Join the workshop", kind: "website_url", value: "https://rosa.surf/workshop", handle: "" }), 303);
  let all = await jobs(slot);
  assert.deepEqual(all.map((j) => [j.kind, JSON.parse(j.payload).argv]), [["cta", ["spine.caption", "cta", "rosa", slot]]]);
  await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE slot_id = ?").bind(slot).run();
  assert.equal(await card(slot, { reset: "1" }), 303);
  all = await jobs(slot);
  assert.equal(all.length, 2);
  assert.equal(all[1].kind, "cta");
});

test("no caption yet: the card changes, nothing is queued (the caption written later follows it)", async () => {
  const slot = "2039-w01-02";
  assert.equal(await card(slot, { brand: "Rosa", cta: "Join the workshop", kind: "website_url", value: "https://rosa.surf/workshop", handle: "" }), 303);
  assert.deepEqual(await jobs(slot), []);
});

test("a second change while the first rewrite waits is a rewrite of its own: the newest card wins", async () => {
  const slot = "2039-w01-01";
  const n = (await jobs(slot)).length;
  assert.equal(await card(slot, { brand: "Rosa", cta: "Join the workshop", kind: "website_url", value: "https://rosa.surf/workshop", handle: "" }), 303);
  assert.equal(await card(slot, { brand: "Rosa", cta: "Join the camp", kind: "website_url", value: "https://rosa.surf/camp", handle: "" }), 303);
  assert.equal((await jobs(slot)).filter((j) => j.kind === "cta").length - (await jobs(slot)).slice(0, n).filter((j) => j.kind === "cta").length, 2);
});
