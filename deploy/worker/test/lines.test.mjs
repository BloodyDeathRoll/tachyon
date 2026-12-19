// The spoken-lines form (src/lines.ts, src/pages/needs.ts): what the member is told before they
// write, a try that does not fit refused with what to change in their language and nothing
// written, a try that fits written into the video's plan and resolved on its task, drafts kept,
// and a suggested version that fits the same rules. Acceptance 2 (form) and 3 of the spec.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { raise } from "../src/blockers.ts";
import { OPS, setState } from "../src/db.ts";
import { check, count, rulesOf } from "../src/lines.ts";
import { pages } from "../src/pages/index.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
let task;
const SLOTS = ["2032-w07-01", "2032-w07-02", "2032-w07-03"];
const ctx = (client = "rosa") => ({ env, client, by: 1, now: Date.now() });
const words = (n, w = "מילה") => Array.from({ length: n }, () => w).join(" ");
const MUST = [["שלום", "עולם"], ["תקרה", "שוק"], ["שעה", "מותג"]];

async function call(method, path, { as = 1, form, json } = {}) {
  const headers = { Cookie: `s=${await mint({ sub: String(as), exp: NOW + 3600_000, ep: 0 }, SECRET)}` };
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
  return { status: res.status, text: await res.text(), headers: res.headers };
}

/** pages() in Node with a scripted writer: the answers Gemini gives, in order. */
async function node(path, json, answers) {
  const asked = [];
  const fetcher = async (url, init) => {
    asked.push({ model: /models\/([^:]+):/.exec(url)?.[1], prompt: JSON.parse(init.body).contents[0].parts[0].text });
    const a = answers.shift();
    if (!a) throw new Error("unexpected call to the writer");
    return a.status ? new Response("{}", { status: a.status }) : Response.json({ candidates: [{ content: { parts: [{ text: a.text }] } }] });
  };
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = 1").first();
  const req = new Request(`http://t${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(json) });
  const res = await pages(req, env, { waitUntil() {} }, user, new URL(req.url), Date.now(), fetcher);
  return { status: res.status, body: await res.json(), asked };
}

const meta = async (slot) => JSON.parse((await env.DB.prepare("SELECT text FROM post_files WHERE slot_id = ? AND name = 'meta.json'").bind(slot).first())?.text ?? "{}");
const jobs = async () => (await env.DB.prepare("SELECT count(*) AS n FROM jobs").first()).n;

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id IN ('rosa', 'acme')")   // a whole card: its own task is not what these tests are about
    .bind(JSON.stringify({ brand: "Rosa", cta: "Link in bio", destination: { kind: "link_in_bio" } })).run();
  env = { ...env, GEMINI_API_KEY: "test-gemini-key" };
  for (const [i, slot] of SLOTS.entries()) {
    await OPS.create_post(ctx(), { slot_id: slot, fields: { scheduled_at: `2032-02-1${i}T06:30:00+00:00` } });
    await setState(ctx(), slot, "BRIEFED", null, {});
    await OPS.set_files(ctx(), { slot_id: slot, files: { "meta.json": JSON.stringify({ title: `Video ${i + 1}`, spoken: { start_sec: 2, end_sec: 12 } }), "caption.txt": "כיתוב של הסרטון\n" } });
  }
  task = (await raise(ctx(), {
    type: "missing_spoken_lines", scope: "batch", scope_key: "2032-W07", title: "Write the lines you say",
    videos: SLOTS.map((slot_id, i) => ({ slot_id, segment: { start_sec: 2, end_sec: 12 }, need: { hook: "מה חדש?", must_say: MUST[i], words: [20, 28] } })),
  })).id;
  await OPS.create_post(ctx("acme"), { slot_id: "2032-w07-09", fields: {} });
  await raise(ctx("acme"), { type: "missing_spoken_lines", scope: "batch", scope_key: "2032-W07", title: "Theirs", videos: ["2032-w07-09"] });
});
after(() => mf.dispose());

test("the rules: words between spaces, required words exactly as written, said in Hebrew for a Hebrew plan", () => {
  const r = rulesOf({ need: { hook: "מה חדש?", must_say: ["שלום", "עולם"], words: [20, 28] } });
  assert.deepEqual(r, { min: 20, max: 28, must: ["שלום", "עולם"], lang: "he" });
  assert.equal(count("  שלום,  עולם — ו 3 "), 4);
  assert.deepEqual(check(`${words(18)} שלום`, r).map((p) => [p.code, p.message]), [
    ["short", "יש כאן 19 מילים וצריך 20 עד 28: הוסיפו עוד 1."], ["missing", 'חסר: "עולם". כתבו את זה בדיוק כך.'],
  ]);
  assert.deepEqual(check(`${words(28)} שלום עולם`, r).map((p) => p.code), ["long"]);
  assert.deepEqual(check(`${words(20)} בשלום לעולם`, r), []);   // a word with a prefix still has it as written
  assert.deepEqual(check("   ", r).map((p) => p.message), ["כתבו את השורות שתגידו בסרטון."]);
  assert.equal(rulesOf({ need: { hook: "Hey", must_say: ["Price"] } }).lang, "en");
  assert.deepEqual(check("the price is right", rulesOf({ need: { must_say: ["Price"] } })), []);   // no timing: no count
});

test("before writing: the page says how many words, which must appear, how long it runs", async () => {
  const r = await call("GET", `/rosa/needs/${task}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /<p class=nreq dir=rtl lang=he>20 עד 28 מילים, בערך 8-12 שניות. חייבות להופיע בדיוק כך: &quot;שלום&quot; ו-&quot;עולם&quot;.<\/p>/);
  assert.match(r.text, new RegExp(`<textarea name='l:${SLOTS[0]}' dir=rtl lang=he`));
  assert.match(r.text, /<li data-w='שעה'>/);
  assert.match(r.text, /<details class=ncap><summary>Caption<\/summary><p dir=auto>כיתוב של הסרטון<\/p>/);
  assert.match(r.text, /Submit all<\/button>/);
});

test("19 words, or a required word missing: refused next to the box, in Hebrew; nothing written, nothing made", async () => {
  const before = await jobs();
  const r = await call("POST", `/rosa/needs/${task}`, { form: { [`l:${SLOTS[0]}`]: `${words(17)} שלום עולם`, [`l:${SLOTS[1]}`]: `${words(22)} תקרה` } });
  assert.equal(r.status, 422);
  assert.match(r.text, /יש כאן 19 מילים וצריך 20 עד 28: הוסיפו עוד 1\./);
  assert.match(r.text, /חסר: &quot;שוק&quot;\. כתבו את זה בדיוק כך\./);
  assert.match(r.text, /aria-invalid=true/);
  assert.match(r.text, /Suggest a version/);
  assert.match(r.text, new RegExp(`${words(17)} שלום עולם</textarea>`));   // what they wrote stays in the box
  assert.equal((await meta(SLOTS[0])).voiceover_script, undefined);
  const b = await OPS.blocker(ctx(), { id: task });
  assert.deepEqual(b.videos.map((v) => v.resolved_at), [null, null, null]);
  assert.equal(await jobs(), before);
});

test("lines that fit, for one video: written into its plan and resolved; the others still wait; twice changes nothing", async () => {
  const lines = `${words(20)} שלום עולם`;
  const r = await call("POST", `/rosa/needs/${task}`, { form: { only: SLOTS[0], [`l:${SLOTS[0]}`]: lines, [`l:${SLOTS[1]}`]: "ignored" } });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("Location"), `/rosa/needs/${task}?got=1&making=1&waits=0`);   // told it is being made
  assert.equal((await meta(SLOTS[0])).voiceover_script, lines);
  assert.equal((await meta(SLOTS[0])).title, "Video 1");   // the rest of the plan as it was
  assert.equal((await meta(SLOTS[1])).voiceover_script, undefined);
  let b = await OPS.blocker(ctx(), { id: task });
  assert.deepEqual([b.status, b.videos.map((v) => v.resolved_at != null)], ["open", [true, false, false]]);
  assert.deepEqual(b.videos[0].value, { text: lines });
  await call("POST", `/rosa/needs/${task}`, { form: { only: SLOTS[0], [`l:${SLOTS[0]}`]: lines } });
  const supplied = (await OPS.blocker_events(ctx(), { id: task })).filter((e) => e.what === "supplied");
  assert.deepEqual(supplied.map((e) => [e.actor, e.new]), [["member", SLOTS[0]]]);
  assert.match((await call("GET", "/rosa")).text, /2 videos need you — 1 thing to fix/);
  // the rest at once: the task closes and the member goes back to the Overview
  const done = await call("POST", `/rosa/needs/${task}`, { form: { [`l:${SLOTS[1]}`]: `${words(20)} תקרה שוק`, [`l:${SLOTS[2]}`]: `${words(21)} שעה מותג` } });
  assert.deepEqual([done.status, done.headers.get("Location")], [303, "/rosa?got=2&making=2&waits=0#needs"]);
  b = await OPS.blocker(ctx(), { id: task });
  assert.equal(b.status, "resolved");
  assert.doesNotMatch((await call("GET", "/rosa")).text, /class='card needs'/);
});

test("a draft is kept as they type and comes back with the page", async () => {
  const t = (await raise(ctx(), { type: "missing_spoken_lines", scope: "video", scope_key: SLOTS[2] + "-again", title: "Lines", videos: [{ slot_id: SLOTS[2], need: { must_say: ["x"] } }] })).id;
  assert.equal((await call("POST", `/rosa/needs/${t}/draft`, { json: { slot_id: SLOTS[2], text: "half a thought" } })).status, 204);
  assert.match((await call("GET", `/rosa/needs/${t}`)).text, /half a thought<\/textarea>/);
  assert.equal((await call("POST", `/rosa/needs/${t}/draft`, { json: { slot_id: "nope", text: "x" } })).status, 404);
});

test("a suggestion fits the same rules: a try that does not is asked again; out of quota, the second model", async () => {
  const t = (await raise(ctx(), { type: "missing_spoken_lines", scope: "video", scope_key: "sugg", title: "Lines", videos: [{ slot_id: SLOTS[1], segment: { start_sec: 0, end_sec: 10 }, need: { hook: "מה?", must_say: ["תקרה"], words: [20, 28] } }] })).id;
  const fits = `${words(21)} תקרה`;
  const r = await node(`/rosa/needs/${t}/suggest`, { slot_id: SLOTS[1], text: "my try" }, [{ status: 429 }, { text: words(5) }, { text: `"${fits}"` }]);
  assert.deepEqual([r.status, r.body], [200, { text: fits }]);
  assert.deepEqual(r.asked.map((a) => a.model), ["gemini-flash-latest", "gemini-flash-lite-latest", "gemini-flash-latest"]);
  assert.match(r.asked[0].prompt, /in Hebrew/);
  assert.match(r.asked[0].prompt, /Between 20 and 28 words/);
  assert.match(r.asked[0].prompt, /"תקרה"/);
  assert.match(r.asked[0].prompt, /my try/);
  const none = await node(`/rosa/needs/${t}/suggest`, { slot_id: SLOTS[1] }, [{ text: "short" }, { text: "short" }, { text: "short" }]);
  assert.deepEqual(none.body, { text: null });   // nothing fitted: nothing offered
  assert.equal((await OPS.blocker(ctx(), { id: t })).videos[0].resolved_at, null);   // a suggestion applies nothing
});

test("another client's task: nothing to read, keep or submit", async () => {
  const theirs = (await OPS.blockers(ctx("acme"), {}))[0];
  assert.ok(theirs);
  assert.equal((await call("GET", `/rosa/needs/${theirs.id}`)).status, 404);
  assert.equal((await call("POST", `/rosa/needs/${theirs.id}`, { form: { "l:x": "y" } })).status, 404);
  assert.equal((await call("POST", `/rosa/needs/${theirs.id}/draft`, { json: { slot_id: "x", text: "y" } })).status, 404);
  assert.equal((await call("POST", `/acme/needs/${theirs.id}/draft`, { json: { slot_id: "x", text: "y" } })).status, 403);
});
