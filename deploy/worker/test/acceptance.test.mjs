// The Member Action Center's acceptance run (#137): the spec's ten tests, end to end, in order, on a
// staging copy of the Worker (Miniflare, never a live account). The fixture: a member's account with
// three planned videos, no spoken lines and no closing card, beside the first account, whose card
// leads to rosa.surf (the incident this work began with). Test 7 lives on the PC side, where plans
// are validated: tests/test_validate.py (a video whose speaker has no lines is held and never made,
// and its task reaches the Worker); it runs in the PC suite, not here. Here the tasks are raised as the
// PC's validation raises them. Test 9 is as decided: there is no deadline.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { blocker, raise } from "../src/blockers.ts";
import { seal } from "../src/crypto.ts";
import { CARD_MINUTE, RESUME_EVERY, tick } from "../src/cron.ts";
import { OPS, setState } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
let card;
let lines;
const M = 2;   // the member: bob, made a member of acme here
const SLOTS = ["2041-w52-01", "2041-w52-02", "2041-w52-03"];
const MUST = [["מחיר", "מי אתם"], ["נתקעתם", "מספרים"], ["שעה", "מותג"]];
const ctx = (client = "acme") => ({ env, client, by: null, now: Date.now() });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const said = (must, n) => [...must, ...Array.from({ length: n - must.join(" ").split(" ").length }, () => "מילה")].join(" ");   // n words with the required ones

async function call(method, path, { as = M, form, multipart } = {}) {
  const headers = { Cookie: `s=${await mint({ sub: String(as), exp: NOW + 3600_000, ep: 0 }, SECRET)}` };
  let body;
  if (form) {
    body = new URLSearchParams(form).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  if (multipart) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(multipart)) fd.append(k, v instanceof Uint8Array ? new Blob([v]) : v, ...(v instanceof Uint8Array ? ["logo.png"] : []));
    const m = new Request("http://x", { method: "POST", body: fd });
    body = new Uint8Array(await m.arrayBuffer());
    headers["Content-Type"] = m.headers.get("Content-Type");
    headers["Content-Length"] = String(body.length);
  }
  const res = await mf.dispatchFetch(`http://t${path}`, { method, headers, body, redirect: "manual" });
  return { status: res.status, text: await res.text(), location: res.headers.get("Location") };
}
const produce = async (client = "acme") => (await env.DB.prepare("SELECT slot_id FROM jobs WHERE client = ? AND kind = 'produce' ORDER BY id").bind(client).all()).results.map((r) => r.slot_id);
const needsSection = (html) => /<section class='card needs' id=needs>[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";

async function planned(client, slot, title, at) {
  await OPS.create_post(ctx(client), { slot_id: slot, fields: { scheduled_at: at } });
  await setState(ctx(client), slot, "BRIEFED", null, {});
  await OPS.set_files(ctx(client), { slot_id: slot, files: { "meta.json": JSON.stringify({ title }), "caption.txt": `${title}.` } });
}

/** What the PC's plan validation raises for a batch of videos whose speaker has no lines (spine/validate.py). */
const linesTask = (week, slots) => ({
  type: "missing_spoken_lines", scope: "batch", scope_key: week, title: "Write the lines you say", explanation: "You speak to camera in these videos.",
  videos: slots.map((slot_id, i) => ({ slot_id, segment: { start_sec: 2, end_sec: 12 }, need: { title: `Video ${i + 1}`, hook: `פתיח ${i + 1}`, must_say: MUST[i], words: [20, 28] } })),
});

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("INSERT INTO memberships (user, client) VALUES (?, 'acme')").bind(M).run();
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id = 'rosa'")
    .bind(JSON.stringify({ brand: "Rosa", cta: "rosa.surf", destination: { kind: "website_url", value: "https://rosa.surf" } })).run();
  await env.DB.prepare("UPDATE clients SET grants = json_remove(COALESCE(grants, '{}'), '$.closing_card') WHERE id = 'acme'").run();
  for (const [i, slot] of SLOTS.entries()) await planned("acme", slot, `Video ${i + 1}`, `2041-12-2${2 + i}T06:30:00+00:00`);
  // the plan's validation, as the PC raises it: one task for the account's card, one for the batch's lines
  card = (await raise(ctx(), { type: "missing_closing_card", scope: "account", title: "Define your closing card", explanation: "Your videos end on your own closing card.", videos: SLOTS }, "system")).id;
  lines = (await raise(ctx(), linesTask("2041-W52", SLOTS), "system")).id;
});
after(() => mf.dispose());

test("1. ONE 'Needs you' section: 3 videos, 2 tasks", async () => {
  const s = needsSection((await call("GET", "/acme")).text);
  assert.equal(s.match(/<section class='card needs'/g)?.length, 1);
  assert.match(s, /3 videos need you — 2 things to fix/);
  assert.equal(s.match(/<li class=ntask>/g)?.length, 2);
  assert.match(s, new RegExp(`href='/acme/needs/${card}'>Define closing card</a>`));
  assert.match(s, new RegExp(`href='/acme/needs/${lines}'>Write the lines</a>`));
});

test("2. each video page shows both tasks; the lines anchored to their segment: hook, timing, 20–28 words, required words", async () => {
  for (const [i, slot] of SLOTS.entries()) {
    const r = (await call("GET", `/acme/v/${slot}`)).text;
    assert.match(r, /Waiting on you<\/h2>/, slot);
    assert.match(r, new RegExp(`href='/acme/needs/${card}'>Define closing card</a>`), slot);
    assert.match(r, new RegExp(`<form method=post action='/acme/needs/${lines}' class=nform>`), slot);
    assert.match(r, /<span>2–12 s<\/span>/, slot);
    assert.match(r, new RegExp(`<span dir=auto>פתיח ${i + 1}</span>`), slot);
    assert.match(r, /<p class=nreq dir=rtl lang=he>20 עד 28 מילים/, slot);
    assert.match(r, new RegExp(`<div class=nbox data-slot='${slot}' data-min='20' data-max='28'>`), slot);   // the live counter's range
    assert.match(r, /<div class=nmeter><span class=wc><\/span><span class=dur><\/span>/, slot);           // where it counts as they type
    assert.match(r, /wc\.textContent=k\+\(max\?' \/ '\+min\+'–'\+max:''\)\+' words'/, slot);            // and the script that counts
    for (const w of MUST[i]) assert.match(r, new RegExp(`<li data-w='${w}'>`), `${slot} ${w}`);
  }
});

test("3. 19 words, or a required word missing: a field-level Hebrew error, nothing made", async () => {
  const short = await call("POST", `/acme/needs/${lines}`, { form: { key: "acc-3-short-1", [`l:${SLOTS[0]}`]: said(MUST[0], 19) } });
  assert.equal(short.status, 422);
  assert.match(short.text, /יש כאן 19 מילים וצריך 20 עד 28: הוסיפו עוד 1\./);
  assert.match(short.text, /aria-invalid=true/);
  const missing = await call("POST", `/acme/needs/${lines}`, { form: { key: "acc-3-miss-1", [`l:${SLOTS[1]}`]: said(["נתקעתם"], 22) } });
  assert.equal(missing.status, 422);
  assert.match(missing.text, /חסר: &quot;מספרים&quot;\. כתבו את זה בדיוק כך\./);
  assert.deepEqual(await produce(), []);
  assert.equal((await blocker(ctx(), lines)).status, "open");
});

test("4. the card defined once: preview, all 3 take it, none shows rosa.surf; a 4th video inherits it with no task", async () => {
  const form = (await call("GET", `/acme/needs/${card}`)).text;
  assert.match(form, /aria-label='Preview of your closing card'/);
  const r = await call("POST", "/acme/settings/brand", { multipart: { key: "acc-4-card-1", back: "needs", brand: "Studio Acme", cta: "Book a call", kind: "website_url", value: "https://acme.example/book", handle: "acme.studio", colors_pref: "none", font_pref: "none", logo: PNG } });
  assert.equal(r.status, 303);
  assert.equal((await blocker(ctx(), card)).status, "resolved");
  for (const slot of SLOTS) {
    const page = (await call("GET", `/acme/v/${slot}`)).text;
    assert.match(page, /<b>Studio Acme<\/b> · Book a call/, slot);
    assert.doesNotMatch(page, /rosa\.surf/, slot);
  }
  for (const path of ["/acme", "/acme/calendar", "/acme/settings", "/acme/settings/brand"]) assert.doesNotMatch((await call("GET", path)).text, /rosa\.surf/, path);
  await planned("acme", "2041-w52-04", "Video 4", "2041-12-26T06:30:00+00:00");   // a 4th, planned later
  const home = needsSection((await call("GET", "/acme")).text);
  assert.doesNotMatch(home, /Define closing card/);
  assert.match((await call("GET", "/acme/v/2041-w52-04")).text, /<b>Studio Acme<\/b> · Book a call/);
});

test("5. valid lines for all 3 in the batch: the task resolves, all 3 are made at once, the member is told; a double submit makes nothing twice", async () => {
  const form = { key: "acc-5-all-1", ...Object.fromEntries(SLOTS.map((s, i) => [`l:${s}`, said(MUST[i], 22)])) };
  const before = (await produce()).length;
  const r = await call("POST", `/acme/needs/${lines}`, { form });
  assert.equal(r.status, 303);
  assert.equal((await blocker(ctx(), lines)).status, "resolved");
  assert.deepEqual((await produce()).slice(before), SLOTS);
  const told = (await call("GET", r.location)).text;
  assert.match(told, /<b>Got it<\/b>3 videos answered\. 3 videos are being made now/);
  assert.match((await call("GET", `/acme/needs/${lines}`)).text, /Lines received for 3 videos\./);   // in the task's conversation too
  await call("POST", `/acme/needs/${lines}`, { form });   // the same submission again
  await call("POST", `/acme/needs/${lines}`, { form: { ...form, key: "acc-5-all-2" } });   // a refresh with a new key
  assert.equal((await produce()).length, before + 3);
});

test("6. one video answered from its own page: the other two stay waiting and in the Overview; the counts move", async () => {
  // a second batch, three videos, one task
  const more = ["2041-w53-01", "2041-w53-02", "2041-w53-03"];
  for (const [i, slot] of more.entries()) await planned("acme", slot, `Later ${i + 1}`, `2041-12-2${7 + i}T06:30:00+00:00`);
  const t = (await raise(ctx(), linesTask("2041-W53", more), "system")).id;
  assert.match(needsSection((await call("GET", "/acme")).text), /3 videos need you — 1 thing to fix/);
  const r = await call("POST", `/acme/needs/${t}`, { form: { key: "acc-6-one-1", only: more[0], back: "video", [`l:${more[0]}`]: said(MUST[0], 22) } });
  assert.equal(r.status, 303);
  assert.match(r.location, new RegExp(`^/acme/v/${more[0]}\\?got=1`));
  assert.equal((await blocker(ctx(), t)).status, "open");
  const home = needsSection((await call("GET", "/acme")).text);
  assert.match(home, /2 videos need you — 1 thing to fix/);
  for (const slot of more.slice(1)) assert.match(home, new RegExp(`/acme/v/${slot}`), slot);   // the two still waiting are listed there
  assert.doesNotMatch(home, new RegExp(`/acme/v/${more[0]}`));
  const task = (await call("GET", `/acme/needs/${t}`)).text;   // and on the task's own page: a box for each of the two left
  for (const slot of more.slice(1)) assert.match(task, new RegExp(`<div class=nbox data-slot='${slot}'`), slot);
  assert.doesNotMatch(task, new RegExp(`<div class=nbox data-slot='${more[0]}'`));
  for (const slot of more.slice(1)) assert.match((await call("GET", `/acme/v/${slot}`)).text, /Waiting on you<\/h2>/, slot);
  assert.doesNotMatch((await call("GET", `/acme/v/${more[0]}`)).text, /<span class='tag need wait'>Waiting on you<\/span>/);
  assert.ok((await produce()).includes(more[0]));   // nothing else held it: it is being made
});

// 7. (PC side) a video whose speaker has no lines is held at validation and never made: in the PC suite,
// tests/test_validate.py: test_a_video_whose_speaker_has_no_lines_is_blocked_and_never_made,
// test_the_blockers_reach_the_worker_one_task_per_cause.

test("8. a fix of ours is a system task: the member sees 'we are fixing this' and is asked nothing; the operator sees it in the queue", async () => {
  const slot = "2041-w52-08";
  await planned("acme", slot, "Video 8", "2041-12-30T06:30:00+00:00");
  const fix = (await raise(ctx(), { type: "system_fix", scope: "video", scope_key: `${slot}:ai-label`, title: "Instagram AI label", assignee: "operator", videos: [slot] }, "system")).id;
  const page = (await call("GET", `/acme/v/${slot}`)).text;
  assert.match(page, /We are fixing this\. Nothing is needed from you\./);
  assert.doesNotMatch(page, /<span class='tag need wait'>Waiting on you<\/span>/);
  assert.equal((await call("GET", `/acme/needs/${fix}`)).status, 404);   // not the member's to open
  const queue = await call("GET", "/admin/needs", { as: 3 });
  assert.equal(queue.status, 200);
  assert.match(queue.text, /Instagram AI label/);
  assert.equal((await call("GET", "/admin/needs")).status, 403);   // the member never sees the queue
});

test("9. (as decided: no deadline) with no answer the videos wait, nothing is made, nothing escalates by time; an answer lets the work go on", async () => {
  const slot = "2041-w53-02";
  const t = (await env.DB.prepare("SELECT blocker_id FROM blocker_videos WHERE slot_id = ? AND resolved_at IS NULL").bind(slot).first()).blocker_id;
  assert.equal((await blocker(ctx(), t)).status, "open");
  const events = async () => (await env.DB.prepare("SELECT COUNT(*) n FROM blocker_events WHERE blocker_id = ?").bind(t).first()).n;
  const before = await events();
  // a month on, the account connected to Instagram and the cron's own to publish, the video's time long
  // passed: the real cron runs at the minutes its hourly work fires (the card look, then the resume look)
  const month = new Date(Date.now() + 30 * 86400_000);
  month.setUTCMinutes(CARD_MINUTE, 0, 0);
  const resume = month.getTime() + (RESUME_EVERY - (CARD_MINUTE % RESUME_EVERY)) * 60_000;
  const calls = [];
  const fetcher = async (url, init = {}) => (calls.push(decodeURIComponent(`${init.method ?? "GET"} ${url} ${init.body ?? ""}`.replaceAll("+", " "))), Response.json({ id: "c1", status_code: "IN_PROGRESS", data: [] }));
  const control = "2041-w53-09";   // a made, approved video due in the same run: the cron does send it
  await planned("acme", control, "Control", "2041-12-31T06:30:00+00:00");
  const ran = [];
  let sentState;
  const was = await env.DB.prepare("SELECT scheduled_at FROM posts WHERE client = 'acme' AND slot_id = ?").bind(slot).first();
  try {
    await env.DB.prepare("UPDATE clients SET publisher = 'worker', status = 'active', token_enc = ?, ig_user_id = '178' WHERE id = 'acme'").bind(await seal("tok", "token-secret")).run();
    await env.DB.prepare("UPDATE posts SET scheduled_at = ? WHERE client = 'acme' AND slot_id = ?").bind(new Date(month.getTime() - 86400_000).toISOString(), slot).run();
    await env.DB.prepare("UPDATE posts SET state = 'QUEUED', r2_key = 'acme/control/v.mp4', scheduled_at = ? WHERE client = 'acme' AND slot_id = ?").bind(new Date(month.getTime() - 86400_000).toISOString(), control).run();
    for (const at of [month.getTime(), resume]) ran.push(await tick({ ...env, TOKEN_SECRET: "token-secret" }, at, fetcher));
    sentState = (await env.DB.prepare("SELECT state FROM posts WHERE client = 'acme' AND slot_id = ?").bind(control).first()).state;
  } finally {
    await env.DB.prepare("UPDATE clients SET publisher = 'local', token_enc = NULL, ig_user_id = NULL WHERE id = 'acme'").run();
    await env.DB.prepare("UPDATE posts SET scheduled_at = ? WHERE client = 'acme' AND slot_id = ?").bind(was.scheduled_at, slot).run();
    await env.DB.prepare("DELETE FROM posts WHERE client = 'acme' AND slot_id = ?").bind(control).run();
  }
  assert.ok(Array.isArray(ran[0].cards) && Array.isArray(ran[1].resumed), JSON.stringify(ran));   // both looks ran, without an error
  for (const r of ran) {
    assert.ok(Array.isArray(r.acme), JSON.stringify(r));                                            // the account's publishing turn ran
    assert.ok(!r.acme.some((l) => /error|not connected/.test(l)), JSON.stringify(r.acme));          // connected, and nothing failed
  }
  const sent = calls.filter((c) => !c.startsWith("GET "));
  assert.equal(sent.filter((c) => c.includes("caption=Control.")).length, 1, JSON.stringify(calls));                                  // the due video was sent, once
  assert.ok(sent.every((c) => c.includes("caption=Control.") || c.includes("creation_id=c1")), JSON.stringify(calls));                // and nothing else but its publish
  assert.equal(sentState, "PUBLISHING");                                                                                              // its row says so too
  const waiting = (await env.DB.prepare("SELECT text FROM post_files WHERE client = 'acme' AND slot_id = ? AND name = 'caption.txt'").bind(slot).first()).text;
  assert.ok(!calls.some((c) => c.includes(waiting)), JSON.stringify(calls));                                                          // the waiting one's caption never went
  assert.equal((await blocker(ctx(), t)).status, "open");      // still waiting, not closed or failed by time
  assert.equal(await events(), before);                         // nothing escalated: no event at all on the task
  assert.equal((await produce()).includes(slot), false);        // nothing made
  const post = await env.DB.prepare("SELECT state, published_at FROM posts WHERE client = 'acme' AND slot_id = ?").bind(slot).first();
  assert.deepEqual([post.state, post.published_at], ["BRIEFED", null]);   // nothing published, though its time passed
  await call("POST", `/acme/needs/${t}`, { form: { key: "acc-9-late-1", [`l:${slot}`]: said(MUST[1], 22) } });
  assert.ok((await produce()).includes(slot));
});

test("10. tenant isolation: no fetching, answering or writing on another member's task by id; another account's card never shows", async () => {
  await planned("rosa", "2041-w52-09", "Theirs", "2041-12-22T06:30:00+00:00");
  const theirs = (await raise(ctx("rosa"), { type: "missing_spoken_lines", scope: "video", scope_key: "2041-w52-09", title: "Their lines", videos: [{ slot_id: "2041-w52-09", need: { must_say: ["x"] } }] }, "system")).id;
  for (const [method, path, opts] of [["GET", `/acme/needs/${theirs}`], ["POST", `/acme/needs/${theirs}`, { form: { key: "acc-10-x-1" } }], ["POST", `/acme/needs/${theirs}/help`]]) {
    assert.equal((await call(method, path, opts)).status, 404, `${method} ${path}`);
  }
  assert.equal((await call("GET", `/rosa/needs/${theirs}`)).status, 403);
  assert.equal((await call("POST", "/acme/thread", { multipart: { target: `task:${theirs}`, body: "hi" } })).status, 404);
  for (const slot of [...SLOTS, "2041-w52-04"]) assert.doesNotMatch((await call("GET", `/acme/v/${slot}`)).text, /rosa\.surf|<b>Rosa<\/b>/, slot);
});
