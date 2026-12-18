// Brand & closing card (src/card.ts, src/pages/brand.ts): an account with no card has its task
// before any video is planned; the member defines the card once, with a logo checked by its bytes
// and kept under the account's own prefix; the task and every video it held resolve; a video can
// override the card's words; nobody reads another account's logo. Acceptance 4 of the spec.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { blockers, raise } from "../src/blockers.ts";
import { lacks, saveCard } from "../src/card.ts";
import { OPS, setState } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const SLOTS = ["2034-w02-01", "2034-w02-02", "2034-w02-03"];
const ctx = (client = "rosa") => ({ env, client, by: 1, now: Date.now() });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const cookie = async (as = 1) => `s=${await mint({ sub: String(as), exp: NOW + 3600_000, ep: 0 }, SECRET)}`;

async function get(path, as = 1, headers = {}) {
  const res = await mf.dispatchFetch(`http://t${path}`, { headers: { Cookie: await cookie(as), ...headers }, redirect: "manual" });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

async function post(path, fields, file, as = 1) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append("logo", new Blob([file.bytes], { type: file.type ?? "image/png" }), file.name ?? "logo.png");
  const multipart = new Request("http://x", { method: "POST", body: fd });   // serialized here: dispatchFetch sends a FormData as text
  const body = new Uint8Array(await multipart.arrayBuffer());
  const res = await mf.dispatchFetch(`http://t${path}`, { method: "POST", headers: { Cookie: await cookie(as), "Content-Type": multipart.headers.get("Content-Type"), "Content-Length": String(body.length) }, body, redirect: "manual" });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

const grants = async (client = "rosa") => JSON.parse((await env.DB.prepare("SELECT grants FROM clients WHERE id = ?").bind(client).first()).grants || "{}");
const CARD = { brand: "COACH & CO", cta: "Book a strategy call", kind: "link_in_bio", value: "", handle: "@coach.co", colors_pref: "none", font_pref: "none" };

before(async () => {
  ({ mf, env } = await start());
  for (const slot of SLOTS) {
    await OPS.create_post(ctx(), { slot_id: slot, fields: {} });
    await setState(ctx(), slot, "BRIEFED", null, {});
    await OPS.set_files(ctx(), { slot_id: slot, files: { "meta.json": JSON.stringify({ title: slot }) } });
  }
});
after(() => mf.dispose());

test("a card's rules are spine/brand.py's", () => {
  assert.deepEqual(lacks(null), ["closing_card"]);
  assert.deepEqual(lacks({}), ["brand", "cta", "destination"]);
  for (const [d, ok] of [[{ kind: "link_in_bio" }, true], [{ kind: "website_url", value: "surf.example" }, false], [{ kind: "website_url", value: "https://surf.example" }, true],
    [{ kind: "whatsapp", value: "+972 50-123-4567" }, true], [{ kind: "whatsapp", value: "call me" }, false], [{ kind: "other", value: "" }, false], [{ kind: "other", value: "the shop" }, true], [{ kind: "pigeon" }, false]]) {
    assert.equal(lacks({ brand: "x", cta: "y", destination: d }).length === 0, ok, JSON.stringify(d));
  }
});

test("no card: the task is on the Overview before any video, and its page is the card's form", async () => {
  const ov = (await get("/rosa")).text;
  assert.match(ov, /Define closing card/);
  const task = (await blockers(ctx())).find((b) => b.type === "missing_closing_card");
  assert.equal(task.scope, "account");
  await raise(ctx(), { type: "missing_closing_card", scope: "account", title: "Define your closing card", videos: SLOTS });   // the plan found it too: the same task
  assert.equal((await blockers(ctx())).filter((b) => b.type === "missing_closing_card").length, 1);
  const page = (await get(`/rosa/needs/${task.id}`)).text;
  assert.match(page, /<form method=post action='\/rosa\/settings\/brand' enctype=multipart\/form-data class=cardf><input type=hidden name=key value='[\w-]+'><input type=hidden name=back value='needs'>/);
  assert.match(page, /aria-label='Preview of your closing card'/);
  assert.match((await get("/rosa/settings")).text, /Brand &amp; closing card[\s\S]*Not set: your videos wait for it\.[\s\S]*Set it up/);
});

test("what does not fit is said next to its field; nothing is saved", async () => {
  const r = await post("/rosa/settings/brand", { ...CARD, brand: "", kind: "website_url", value: "coach.co", colors_pref: "set", colors: "gold" });
  assert.equal(r.status, 422);
  assert.match(r.text, /Write the name exactly as it should appear\./);
  assert.match(r.text, /Write the full address, starting with https:\/\//);
  assert.match(r.text, /Colours as #RRGGBB/);
  assert.equal((await grants()).closing_card, undefined);
  const fake = await post("/rosa/settings/brand", CARD, { bytes: new TextEncoder().encode("<html><script>alert(1)</script>"), name: "logo.png" });
  assert.equal(fake.status, 422);
  assert.match(fake.text, /The logo must be a PNG \(transparent is best\), a JPEG or a WebP\./);
  const big = await post("/rosa/settings/brand", CARD, { bytes: new Uint8Array(2 * 1024 * 1024 + 1).fill(0x89) });
  assert.match(big.text, /The logo is larger than 2 MB\./);
  const huge = await post("/rosa/settings/brand", CARD, { bytes: new Uint8Array(3 * 1024 * 1024).fill(0x89) });
  assert.equal(huge.status, 413);   // refused before the body is read
  assert.equal((await grants()).closing_card, undefined);
});

test("the card defined once: saved with its logo, the task and every video it held resolve, nothing left to fix", async () => {
  const r = await post("/rosa/settings/brand", { ...CARD, back: "needs" }, { bytes: PNG });
  assert.deepEqual([r.status, r.headers.get("Location")], [303, "/rosa?got=3&making=3&waits=0#needs"]);   // the three it held are made now
  const card = (await grants()).closing_card;
  const KEY = card.logo_key;
  assert.match(KEY, /^rosa\/brand\/logo-[0-9a-f]{16}\.png$/);   // a key of its own: a new logo never overwrites the one a card still names
  assert.deepEqual({ ...card, logo_sha: card.logo_sha.length, logo_key: "k" }, {
    brand: "COACH & CO", cta: "Book a strategy call", destination: { kind: "link_in_bio" }, handle: "@coach.co", colors: "none", font: "none",
    logo: "clients/rosa/assets/logo.png", logo_key: "k", logo_sha: 64, logo_type: "image/png",
  });
  assert.deepEqual(new Uint8Array(await (await env.MEDIA.get(KEY)).arrayBuffer()), PNG);
  assert.equal((await grants()).ig_user_id, undefined);   // the other grants as they were (columns are not grants)
  const all = await blockers(ctx(), "all");
  const task = all.find((b) => b.type === "missing_closing_card");
  assert.equal(task.status, "resolved");
  assert.deepEqual(task.videos.map((v) => v.resolved_at != null), [true, true, true]);
  assert.doesNotMatch((await get("/rosa")).text, /class='card needs'/);   // a new video inherits it: nothing to ask
  assert.equal((await blockers(ctx())).filter((b) => b.type === "missing_closing_card").length, 0);
  const logo = await get("/rosa/settings/brand/logo");
  assert.deepEqual([logo.status, logo.headers.get("Content-Type"), logo.headers.get("X-Content-Type-Options")], [200, "image/png", "nosniff"]);
  const pc = await mf.dispatchFetch("http://t/api/brand/rosa/logo", { headers: { Authorization: `Bearer ${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}` } });
  assert.equal(pc.status, 200);
  // saved again without a file: the logo stays
  await post("/rosa/settings/brand", { ...CARD, cta: "Book a call" });
  assert.deepEqual([(await grants()).closing_card.cta, (await grants()).closing_card.logo_key], ["Book a call", KEY]);
  // a plain look at the Overview writes nothing
  const before = (await env.DB.prepare("SELECT count(*) AS n FROM blocker_events").first()).n;
  await get("/rosa");
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM blocker_events").first()).n, before);
});

test("another account's logo is never served, whatever its card says", async () => {
  await env.DB.prepare("UPDATE clients SET grants = ? WHERE id = 'acme'").bind(JSON.stringify({ closing_card: { brand: "A", cta: "B", destination: { kind: "link_in_bio" }, logo_key: "rosa/brand/logo.png" } })).run();
  assert.equal((await get("/acme/settings/brand/logo", 3)).status, 404);   // root is an admin: the key is rosa's, not acme's
  assert.equal((await get("/acme/settings/brand/logo")).status, 403);   // alice is no member of acme
  const bob = await mf.dispatchFetch("http://t/api/brand/rosa/logo", { headers: { Authorization: `Bearer ${await mint({ sub: "2", exp: NOW + 3600_000, ep: 0 }, SECRET)}` } });
  assert.equal(bob.status, 403);
});

test("a video can have its own words on the card, marked as an override, and go back to the account's", async () => {
  const slot = SLOTS[0];
  const page = (await get(`/rosa/v/${slot}`)).text;
  assert.match(page, /<h2>Closing card<\/h2><p dir=auto style='margin:8px 0 0'><b>COACH &amp; CO<\/b> · Book a call<\/p><p class=hint>The account&#39;s card\.<\/p>|<h2>Closing card<\/h2><p dir=auto style='margin:8px 0 0'><b>COACH &amp; CO<\/b> · Book a call<\/p><p class=hint>The account's card\.<\/p>/);
  const r = await post(`/rosa/v/${slot}/card`, { brand: "COACH & CO", cta: "Join the workshop", kind: "website_url", value: "https://coach.example/workshop", handle: "" });
  assert.equal(r.status, 303);
  const meta = JSON.parse((await OPS.files(ctx(), { slot_id: slot }))["meta.json"]);
  assert.deepEqual(meta.closing_card, { brand: "COACH & CO", cta: "Join the workshop", destination: { kind: "website_url", value: "https://coach.example/workshop" }, handle: "" });   // an emptied handle: none on this video
  assert.equal(meta.title, slot);
  assert.match((await get(`/rosa/v/${slot}`)).text, /Closing card <span class='tag need wait'>Override<\/span>[\s\S]*Join the workshop/);
  await post(`/rosa/v/${slot}/card`, { reset: "1" });
  assert.equal(JSON.parse((await OPS.files(ctx(), { slot_id: slot }))["meta.json"]).closing_card, undefined);
});

test("a card whose logo lives in the repo keeps it when its words are saved", async () => {
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id = 'acme'")
    .bind(JSON.stringify({ brand: "A", cta: "B", destination: { kind: "link_in_bio" }, logo: "engines/remotion/public/fonts/a.svg", name_with_logo: false, caption_ctas: ["x"] })).run();
  assert.equal((await post("/acme/settings/brand", { ...CARD, brand: "A2" }, null, 3)).status, 303);
  const c = (await grants("acme")).closing_card;
  assert.deepEqual([c.brand, c.logo, c.name_with_logo, c.caption_ctas], ["A2", "engines/remotion/public/fonts/a.svg", false, ["x"]]);
});

test("a video's own card without a handle shows none; a removed logo is gone from storage", async () => {
  const slot = SLOTS[1];
  await post(`/rosa/v/${slot}/card`, { brand: "COACH & CO", cta: "Join", kind: "link_in_bio", handle: "" });
  assert.equal(JSON.parse((await OPS.files(ctx(), { slot_id: slot }))["meta.json"]).closing_card.handle, "");
  const key = (await grants()).closing_card.logo_key;
  assert.ok(await env.MEDIA.get(key));
  await post("/rosa/settings/brand", { ...CARD, logo_remove: "1" });
  const c = (await grants()).closing_card;
  assert.deepEqual([c.logo, c.logo_key], [undefined, undefined]);
  assert.equal(await env.MEDIA.get(key), null);
});

test("a save from a second tab, opened before a new logo was saved, keeps the new logo", async () => {
  await post("/rosa/settings/brand", CARD, { bytes: PNG });
  const stale = (await grants()).closing_card;   // the second tab's form was loaded here
  await post("/rosa/settings/brand", CARD, { bytes: new Uint8Array([...PNG, 9]) });
  const fresh = (await grants()).closing_card.logo_key;
  assert.notEqual(fresh, stale.logo_key);
  assert.equal(await env.MEDIA.get(stale.logo_key), null);   // the replaced logo is gone
  await saveCard(ctx(), { ...stale, cta: "Late tab" }, null);
  const c = (await grants()).closing_card;
  assert.deepEqual([c.cta, c.logo_key], ["Late tab", fresh]);   // never a card naming a deleted logo
  assert.ok(await env.MEDIA.get(fresh));
});

test("a save from a tab opened before a logo was added keeps it; one opened before it was removed keeps it removed", async () => {
  await post("/rosa/settings/brand", { ...CARD, logo_remove: "1" });
  const bare = (await grants()).closing_card;   // a tab loaded with no logo on the card
  await post("/rosa/settings/brand", CARD, { bytes: new Uint8Array([...PNG, 7]) });
  const added = (await grants()).closing_card.logo_key;
  await saveCard(ctx(), { ...bare, cta: "From the bare tab" }, null);
  let c = (await grants()).closing_card;
  assert.deepEqual([c.cta, c.logo_key], ["From the bare tab", added]);
  assert.ok(await env.MEDIA.get(added));
  const withLogo = c;   // a tab loaded with the logo on the card
  await post("/rosa/settings/brand", { ...CARD, logo_remove: "1" });
  assert.equal(await env.MEDIA.get(added), null);
  await saveCard(ctx(), { ...withLogo, cta: "From the old tab" }, null);
  c = (await grants()).closing_card;
  assert.deepEqual([c.cta, c.logo, c.logo_key], ["From the old tab", undefined, undefined]);   // never a card naming a deleted logo
});
