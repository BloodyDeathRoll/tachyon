// A closing card Tachyon makes for an account with none (operator, 2026-12-19), saved by the PC
// through `card_draft` (src/card.ts draftCard): the account's card, marked made for it; the card
// task resolved as the system's and its videos made; never over a card the account has, and once
// the member saves the card it is theirs.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { blocker, events, raise } from "../src/blockers.ts";
import { OPS, setState } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const ctx = () => ({ env, client: "rosa", by: 1, now: Date.now() });
const grants = async () => JSON.parse((await env.DB.prepare("SELECT grants FROM clients WHERE id = 'rosa'").first()).grants || "{}");
const CARD = { brand: "Bare Studio", cta: "Book a class", destination: { kind: "link_in_bio" } };

async function op(card) {
  const res = await mf.dispatchFetch("http://t/api/db/rosa/card_draft", { method: "POST", body: JSON.stringify({ card }),
    headers: { Authorization: `Bearer ${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}`, "Content-Type": "application/json" } });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("UPDATE clients SET grants = json_remove(COALESCE(grants, '{}'), '$.closing_card') WHERE id = 'rosa'").run();
  await OPS.create_post(ctx(), { slot_id: "2040-w01-01", fields: {} });
  await setState(ctx(), "2040-w01-01", "BRIEFED", null, {});
});
after(() => mf.dispose());

test("made for an account with none: saved and marked, the task resolved by the system, its video made", async () => {
  const id = (await raise(ctx(), { type: "missing_closing_card", scope: "account", title: "Define your closing card", videos: ["2040-w01-01"] })).id;
  await OPS.create_post(ctx(), { slot_id: "2040-w01-02", fields: {} });
  const logoTask = (await raise(ctx(), { type: "missing_brand_asset", scope: "account", title: "Upload your logo", videos: ["2040-w01-02"] })).id;
  assert.equal((await op({ brand: "Bare Studio" })).status, 400);   // not whole: nothing saved
  for (const destination of [{ kind: "whatsapp", value: "+972501234567" }, { kind: "website_url", value: "http://bare.example" }, { kind: "other", value: "x" }]) {
    assert.equal((await op({ ...CARD, destination })).status, 400, JSON.stringify(destination));   // a made card leads to its link in bio or its own https site only
  }
  assert.equal((await grants()).closing_card, undefined);
  const r = await op({ ...CARD, made_by: "member", logo_key: "acme/brand/x.png" });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.result.saved, r.body.result.freed, r.body.result.making], [true, ["2040-w01-01"], ["2040-w01-01"]]);
  assert.deepEqual((await grants()).closing_card, { ...CARD, made_by: "tachyon" });   // only the card's own fields; marked as made for it
  assert.equal((await blocker(ctx(), id)).status, "resolved");
  assert.equal((await blocker(ctx(), logoTask)).status, "open");   // no logo was given: that task stays the member's
  assert.deepEqual((await events(ctx(), id)).filter((e) => e.what === "status").at(-1).actor, "system");
});

test("never over the account's own card; the member's save makes it theirs", async () => {
  const r = await op({ ...CARD, brand: "Something Else" });
  assert.equal(r.body.result.saved, false);
  assert.equal((await grants()).closing_card.brand, "Bare Studio");
  const page = await mf.dispatchFetch("http://t/rosa/settings", { headers: { Cookie: `s=${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}` } });
  assert.match(await page.text(), /Made for you from your brand files: change it any time\./);
  const fd = new URLSearchParams({ brand: "Bare Studio", cta: "Book a class today", kind: "link_in_bio", value: "", handle: "", colors_pref: "none", font_pref: "none" });
  const m = new Request("http://x", { method: "POST", body: (() => { const f = new FormData(); for (const [k, v] of fd) f.append(k, v); return f; })() });
  const body = new Uint8Array(await m.arrayBuffer());
  const saved = await mf.dispatchFetch("http://t/rosa/settings/brand", { method: "POST", redirect: "manual", body,
    headers: { Cookie: `s=${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}`, "Content-Type": m.headers.get("Content-Type"), "Content-Length": String(body.length) } });
  assert.equal(saved.status, 303);
  assert.equal((await grants()).closing_card.made_by, undefined);   // theirs now
});

test("a card the member began (a name, no line yet) is theirs to finish: nothing made over it", async () => {
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id = 'acme'").bind(JSON.stringify({ brand: "Acme", cta: "" })).run();
  const res = await mf.dispatchFetch("http://t/api/db/acme/card_draft", { method: "POST", body: JSON.stringify({ card: CARD }),
    headers: { Authorization: `Bearer ${await mint({ sub: "3", exp: NOW + 3600_000, ep: 0 }, SECRET)}`, "Content-Type": "application/json" } });
  assert.equal((await res.json()).result.saved, false);
  const g = JSON.parse((await env.DB.prepare("SELECT grants FROM clients WHERE id = 'acme'").first()).grants);
  assert.deepEqual(g.closing_card, { brand: "Acme", cta: "" });
});
