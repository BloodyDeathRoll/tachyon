// Spoken lines drafted before the member writes (#140; src/lines.ts draftLines, the cron's
// DRAFT_MINUTE): each waiting video gets a version that already fits, shown in its box as Tachyon's
// draft. It is never applied by itself: the member edits it or submits it as it is, through the same
// checks as their own. Never written over what they typed; a video no version fits is not asked again.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { blocker, raise } from "../src/blockers.ts";
import { DRAFT_MINUTE, tick } from "../src/cron.ts";
import { OPS, setState } from "../src/db.ts";
import { DRAFTS_PER_HOUR } from "../src/lines.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const ctx = (client = "rosa") => ({ env, client, by: null, now: Date.now() });
const words = (n, w = "מילה") => Array.from({ length: n }, () => w).join(" ");
const fits = (must) => `${words(21)} ${must.join(" ")}`;

async function call(method, path, { form, json } = {}) {
  const headers = { Cookie: `s=${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}` };
  let body;
  if (form) {
    body = new URLSearchParams(form).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  if (json) {
    body = JSON.stringify(json);
    headers["Content-Type"] = "application/json";
  }
  const res = await mf.dispatchFetch(`http://t${path}`, { method, headers, body, redirect: "manual" });
  return { status: res.status, text: await res.text() };
}

/** The writer, scripted: the answers Gemini gives, in order; any other call fails the test. */
function writer(answers) {
  const asked = [];
  const fetcher = async (url, init) => {
    assert.match(url, /generativelanguage\.googleapis\.com/, "only the writer is called");
    asked.push(JSON.parse(init.body).contents[0].parts[0].text);
    const a = answers.shift();
    if (!a) throw new Error("unexpected call to the writer");
    return a.status ? new Response("{}", { status: a.status }) : Response.json({ candidates: [{ content: { parts: [{ text: a.text }] } }] });
  };
  return { fetcher, asked };
}

let hour = 0;
/** The cron at its drafting minute, a new hour each time. */
async function draftHour(answers, key = "test-gemini-key") {
  const at = new Date(Date.now() + ++hour * 3600_000);
  at.setUTCMinutes(DRAFT_MINUTE, 0, 0);
  const w = writer(answers);
  const out = await tick({ ...env, GEMINI_API_KEY: key }, at.getTime(), w.fetcher);
  return { out, asked: w.asked };
}

const row = async (id, slot) => env.DB.prepare("SELECT text, made_by FROM blocker_drafts WHERE blocker_id = ? AND slot_id = ?").bind(id, slot).first();
const jobs = async () => (await env.DB.prepare("SELECT count(*) AS n FROM jobs").first()).n;

async function planned(client, slot) {
  await OPS.create_post(ctx(client), { slot_id: slot, fields: { scheduled_at: "2033-02-10T06:30:00+00:00" } });
  await setState(ctx(client), slot, "BRIEFED", null, {});
  await OPS.set_files(ctx(client), { slot_id: slot, files: { "meta.json": JSON.stringify({ title: slot }), "caption.txt": "כיתוב של הסרטון\n" } });
}
const task = async (key, slots, must, client = "rosa") => (await raise(ctx(client), {
  type: "missing_spoken_lines", scope: "batch", scope_key: key, title: "Write the lines you say",
  videos: slots.map((slot_id, i) => ({ slot_id, segment: { start_sec: 2, end_sec: 12 }, need: { hook: "מה חדש?", must_say: must[i], words: [20, 28] } })),
}, "system")).id;

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id IN ('rosa', 'acme')")   // a whole card: not what these tests are about
    .bind(JSON.stringify({ brand: "Rosa", cta: "Link in bio", destination: { kind: "link_in_bio" } })).run();
});
after(() => mf.dispose());

test("each waiting video gets a draft that fits, marked as Tachyon's; nothing is applied or made", async () => {
  const slots = ["2033-w07-01", "2033-w07-02"];
  for (const s of slots) await planned("rosa", s);
  const must = [["שלום", "עולם"], ["תקרה", "שוק"]];
  const t = await task("2033-W07", slots, must);
  const before = await jobs();
  const { out, asked } = await draftHour([{ text: fits(must[0]) }, { text: `"${fits(must[1])}"` }]);
  assert.deepEqual(out.drafts, [`rosa ${slots[0]}: drafted`, `rosa ${slots[1]}: drafted`]);
  assert.match(asked[0], /in Hebrew/);
  assert.match(asked[0], /Between 20 and 28 words/);
  assert.match(asked[0], /"שלום", "עולם"/);
  for (const [i, s] of slots.entries()) assert.deepEqual({ ...(await row(t, s)) }, { text: fits(must[i]), made_by: "tachyon" });
  const b = await blocker(ctx(), t);
  assert.deepEqual([b.status, b.videos.map((v) => v.resolved_at)], ["open", [null, null]]);   // a draft applies nothing
  assert.equal(await jobs(), before);                                                        // and makes nothing
  const page = (await call("GET", `/rosa/needs/${t}`)).text;
  assert.equal(page.match(/<p class=ndraft>Draft by Tachyon\. Edit it, or submit it as it is\./g)?.length, 2);   // clearly marked as a draft
  assert.ok(page.includes(`>${fits(must[0])}</textarea>`));
  const video = (await call("GET", `/rosa/v/${slots[0]}`)).text;   // on the video page too
  assert.match(video, /<p class=ndraft>Draft by Tachyon/);
  assert.equal((await draftHour([])).out.drafts.length, 0);   // drafted once: the next hour asks nothing
});

test("never over what the member typed; once they change a draft it is theirs", async () => {
  const slots = ["2033-w08-01", "2033-w08-02"];
  for (const s of slots) await planned("rosa", s);
  const must = [["אחת"], ["שתיים"]];
  const t = await task("2033-W08", slots, must);
  assert.equal((await call("POST", `/rosa/needs/${t}/draft`, { json: { slot_id: slots[0], text: "my own start" } })).status, 204);
  const { out } = await draftHour([{ text: fits(must[1]) }]);
  assert.deepEqual(out.drafts, [`rosa ${slots[1]}: drafted`]);   // only the empty box
  assert.deepEqual({ ...(await row(t, slots[0])) }, { text: "my own start", made_by: null });
  assert.equal((await call("POST", `/rosa/needs/${t}/draft`, { json: { slot_id: slots[1], text: `${fits(must[1])} שלי` } })).status, 204);
  assert.deepEqual({ ...(await row(t, slots[1])) }, { text: `${fits(must[1])} שלי`, made_by: null });
  assert.doesNotMatch((await call("GET", `/rosa/needs/${t}`)).text, /<p class=ndraft>/);   // theirs now: no draft label
});

test("submitted as it is, a draft goes through the same checks as their own", async () => {
  const slots = ["2033-w09-01", "2033-w09-02"];
  for (const s of slots) await planned("rosa", s);
  const must = [["ים"], ["חול"]];
  const t = await task("2033-W09", slots, must);
  await draftHour([{ text: fits(must[0]) }, { text: fits(must[1]) }]);
  await env.DB.prepare("UPDATE blocker_drafts SET text = ? WHERE blocker_id = ? AND slot_id = ?").bind(words(5), t, slots[1]).run();   // a draft that does not fit
  const bad = await call("POST", `/rosa/needs/${t}`, { form: { key: "d-1", [`l:${slots[1]}`]: words(5) } });
  assert.equal(bad.status, 422);
  assert.match(bad.text, /יש כאן 5 מילים וצריך 20 עד 28/);
  const ok = await call("POST", `/rosa/needs/${t}`, { form: { key: "d-2", only: slots[0], [`l:${slots[0]}`]: fits(must[0]) } });
  assert.equal(ok.status, 303);
  assert.deepEqual((await blocker(ctx(), t)).videos.map((v) => v.resolved_at != null), [true, false]);
});

test("no version fits: marked tried, no label, not asked again; a refusal is tried again next hour", async () => {
  const slots = ["2033-w10-01", "2033-w10-02"];
  for (const s of slots) await planned("rosa", s);
  const t = await task("2033-W10", slots, [["א"], ["ב"]]);
  const first = await draftHour([{ text: "short" }, { text: "short" }, { text: "short" }, { status: 400 }]);
  assert.deepEqual(first.out.drafts.map((l) => l.replace(/: .*/, "")), [`rosa ${slots[0]}`, `rosa ${slots[1]}`]);
  assert.match(first.out.drafts[0], /none fits$/);
  assert.match(first.out.drafts[1], /refused \(400\)/);
  assert.deepEqual({ ...(await row(t, slots[0])) }, { text: "", made_by: "tachyon" });
  assert.equal(await row(t, slots[1]), null);
  assert.doesNotMatch((await call("GET", `/rosa/needs/${t}`)).text, /<p class=ndraft>/);
  const next = await draftHour([{ text: fits(["ב"]) }]);
  assert.deepEqual(next.out.drafts, [`rosa ${slots[1]}: drafted`]);   // only the refused one, again
});

test("at most a few videos an hour, across accounts; none without a key", async () => {
  const slots = Array.from({ length: DRAFTS_PER_HOUR + 1 }, (_, i) => `2033-w11-0${i + 1}`);
  for (const s of slots) await planned("acme", s);
  await task("2033-W11", slots, slots.map(() => ["ג"]), "acme");
  const none = await tick({ ...env, GEMINI_API_KEY: undefined }, (() => { const d = new Date(Date.now() + ++hour * 3600_000); d.setUTCMinutes(DRAFT_MINUTE, 0, 0); return d.getTime(); })(), async () => assert.fail("no key: no call"));
  assert.equal(none.drafts, undefined);
  const { out } = await draftHour(slots.slice(0, DRAFTS_PER_HOUR).map(() => ({ text: fits(["ג"]) })));
  assert.equal(out.drafts.length, DRAFTS_PER_HOUR);
  assert.ok(out.drafts.every((l) => l.startsWith("acme ")), JSON.stringify(out.drafts));
  assert.deepEqual((await draftHour([{ text: fits(["ג"]) }])).out.drafts, [`acme ${slots[DRAFTS_PER_HOUR]}: drafted`]);   // the rest next hour
});
