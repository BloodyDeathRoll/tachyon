// The dashboard pages (src/pages/) over HTTP with the `s` cookie, against the harness D1 and
// R2: membership, the overview, the video page and its POSTs (slot picking as
// tests/test_dashboard.py pins it), the player route. The two actions that call Meta (link
// by hand, remove) run `pages()` in Node with a scripted fetcher, as publish.test.mjs does.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { seal } from "../src/crypto.ts";
import { iso, OPS, setState } from "../src/db.ts";
import { pages } from "../src/pages/index.ts";
import { nextWeek } from "../src/pages/overview.ts";
import { resumeWeeks } from "../src/jobs.ts";
import { DEFAULT_SLOTS, nextFree } from "../src/pages/schedule.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const script = [];
const calls = [];
const fetcher = async (url, init = {}) => {
  calls.push({ method: init.method ?? "GET", url });
  const next = script.shift();
  if (!next) throw new Error(`unexpected fetch ${url}`);
  return new Response(JSON.stringify(next.body ?? {}), { status: next.status ?? 200 });
};

before(async () => {
  ({ mf, env } = await start());
  env = { ...env, TOKEN_SECRET: "token-secret" };
  await env.DB.prepare("UPDATE clients SET token_enc = ?, ig_user_id = '178', ig_username = 'rosa.surf' WHERE id = 'rosa'").bind(await seal("tok", "token-secret")).run();
});
after(() => mf.dispose());

const tokenFor = (id) => mint({ sub: String(id), exp: NOW + 3600_000, ep: 0 }, SECRET);
const ctx = () => ({ env, client: "rosa", by: 1, now: Date.now() });
const post = (slot) => env.DB.prepare("SELECT * FROM posts WHERE slot_id = ?").bind(slot).first();
const file = async (slot, name) => (await env.DB.prepare("SELECT text FROM post_files WHERE slot_id = ? AND name = ?").bind(slot, name).first())?.text;
const meta = async (slot) => JSON.parse((await file(slot, "meta.json")) ?? "{}");

/** GET or a form POST as a signed-in browser; `as: null` for no cookie. */
async function call(method, path, { as = 1, form, headers = {} } = {}) {
  if (as !== null) headers.Cookie = `s=${await tokenFor(as)}`;
  let body;
  if (form) {
    body = new URLSearchParams(form).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  const res = await mf.dispatchFetch(`http://t${path}`, { method, headers, body, redirect: "manual" });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

/** A slot waiting for approval, with a caption and meta. */
async function waiting(slot, { scheduled_at = null, title = `Video ${slot}`, meta: m = {}, file: withFile = false, state = "NEEDS_APPROVAL" } = {}) {
  await OPS.create_post(ctx(), { slot_id: slot, fields: scheduled_at ? { scheduled_at } : {} });
  const chain = ["BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL"];
  for (const s of chain.slice(0, chain.indexOf(state) + 1)) await setState(ctx(), slot, s, null, {});
  await OPS.set_files(ctx(), { slot_id: slot, files: { "caption.txt": `Caption of ${slot}\n`, "meta.json": JSON.stringify({ title, ...m }) } });
  if (withFile) {
    await env.MEDIA.put(`rosa/${slot}/v.mp4`, "not really mp4");
    await env.MEDIA.put(`rosa/${slot}/c.jpg`, "jpg");
    await env.DB.prepare("UPDATE posts SET r2_key = ?, cover_key = ? WHERE slot_id = ?").bind(`rosa/${slot}/v.mp4`, `rosa/${slot}/c.jpg`, slot).run();
  }
}

/** pages() in Node for the Meta-backed actions: the same D1, a scripted fetcher. */
async function node(method, path, form) {
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = 1").first();
  const req = new Request(`http://t${path}`, { method, body: form ? new URLSearchParams(form) : undefined });
  const res = await pages(req, env, { waitUntil() {} }, user, new URL(req.url), Date.now(), fetcher);
  return { status: res.status, text: await res.text(), headers: res.headers };
}

test("next_free skips taken slots and has no lead", () => {
  const at = Date.parse("2026-10-25T06:10:00Z");
  assert.equal(nextFree(new Set(), {}, at), "2026-10-25T06:30:00+00:00"); // 20 min ahead is still ahead
  assert.equal(nextFree(new Set(["2026-10-25T06:30:00+00:00"]), {}, at), "2026-10-25T18:30:00+00:00");
  assert.equal(nextFree(new Set(), {}, Date.parse("2026-10-25T06:30:00Z")), "2026-10-25T18:30:00+00:00"); // exactly now has passed
  assert.equal(nextFree(new Set(), { slots: ["23:00", "01:00"] }, at), "2026-10-25T23:00:00+00:00");
});

test("a non-member gets 403; signed out, a page sends you to sign in and back", async () => {
  assert.equal((await call("GET", "/rosa", { as: 2 })).status, 403);
  const out = await call("GET", "/rosa/calendar?view=month", { as: null });
  assert.equal(out.status, 302);
  const to = new URL(out.headers.get("Location"));
  assert.equal(to.pathname, "/login");
  assert.equal(to.searchParams.get("next"), "/rosa/calendar?view=month");
  assert.equal(new URL((await call("GET", "/", { as: null })).headers.get("Location")).pathname, "/app");
  assert.equal(new URL((await call("GET", "/app", { as: null })).headers.get("Location")).pathname, "/login");
  assert.equal((await call("GET", "/me", { as: null })).status, 401); // the PCs' JSON keeps its 401
  assert.equal((await call("GET", "/rosa/nothing")).status, 404);
});

test("/app: straight to the first client's dashboard; no client, the who-you-are page; the user at the sidebar's foot opens the account page", async () => {
  const home = await call("GET", "/app");
  assert.equal(home.status, 302);
  assert.equal(new URL(home.headers.get("Location"), "http://t").pathname, "/rosa");
  const dash = await call("GET", "/rosa");
  assert.match(dash.text, /<a class='me' href='\/account' title='Your account'>/);
  const acct = await call("GET", "/account");
  assert.equal(acct.status, 200);
  assert.match(acct.text, /<a class='me on' href='\/account'/);
  assert.match(acct.text, /<form method=post action='\/auth\/logout'/);
  assert.match(acct.text, /href='\/login\?pc=1'/);
  assert.match(acct.text, /href='\/connect\/rosa'/);
  const none = await call("GET", "/app", { as: 2 });
  assert.match(none.text, /No clients yet/);
  assert.match(none.text, /<div class=shell><aside>/); // the same shell as with clients: the side menu and all
  assert.match(none.text, /<a href='\/app' class='on'>.*Overview<\/a>/); // the menu's items lead here, not to a client that is not there
  assert.doesNotMatch(none.text, /href='\/\//);
  const bye = await call("POST", "/auth/logout", { as: 2, form: {} });
  assert.equal(bye.status, 303);
  assert.equal(bye.headers.get("Location"), "/login");
  assert.match(bye.headers.get("Set-Cookie"), /^s=;.*Max-Age=0/);
  assert.equal((await call("GET", "/me", { as: 2 })).status, 401); // the old session is dead too
  await env.DB.prepare("UPDATE users SET session_epoch = 0 WHERE id = 2").run(); // the later tests' tokens use epoch 0
});

test("the overview lists a video under its state; the filter runs in the page", async () => {
  await waiting("a1", { title: "Reef hop", file: true });
  await waiting("p1", { title: "Already out" });
  for (const s of ["APPROVED", "QUEUED", "PUBLISHING"]) await setState(ctx(), "p1", s, null, {});
  await setState(ctx(), "p1", "PUBLISHED", null, { ig_media_id: "m1", permalink: "https://instagram.com/reel/m1", published_at: iso(Date.now() - 3600_000) });
  await setState(ctx(), "p1", "MEASURING", null, {});
  const r = await call("GET", "/rosa");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("Content-Security-Policy"), /script-src 'unsafe-inline'/);
  assert.match(r.text, /Reef hop/);
  assert.match(r.text, /Needs approval/);
  assert.match(r.text, /1 to approve/);
  assert.match(r.text, /\/m\/rosa\/a1\/cover/);
  assert.match(r.text, /Already out/);
  assert.match(r.text, /<a class=vid data-cls='need' href='\/rosa\/v\/a1'>/); // the filter's script hides cards by data-cls
  assert.match(r.text, /<a class=vid data-cls='live' href='\/rosa\/v\/p1'>/);
  assert.match(r.text, /<button type=button data-f='live' class=''>Live<i>1<\/i><\/button>/);
  assert.doesNotMatch(r.text, /Acme/); // alice is no member of acme: the switcher lists rosa alone
});

test("the video page: the caption, the R2 player until publish, the permalink after", async () => {
  const r = await call("GET", "/rosa/v/a1");
  assert.equal(r.status, 200);
  assert.match(r.text, /Caption of a1/);
  assert.match(r.text, /src='\/m\/rosa\/a1\/video'/);
  assert.match(r.text, /value=approve/);
  assert.match(r.text, /Save text/);
  assert.match(r.text, /<time datetime="/); // the preview slot, in the browser's zone
  assert.doesNotMatch(r.text, /class='seg fmtseg'/); // no story cut: no Reel/Story switch
  assert.match(r.text, /Download reel/);
  await env.DB.prepare("UPDATE posts SET story_key = 'rosa/a1/s.mp4' WHERE slot_id = 'a1'").run();
  const reel = await call("GET", "/rosa/v/a1");
  assert.match(reel.text, /class='seg fmtseg'><a href='\/rosa\/v\/a1' class='on'>Reel<\/a><a href='\/rosa\/v\/a1\?as=story' class=''>Story/);
  const story = await call("GET", "/rosa/v/a1?as=story");
  assert.match(story.text, /src='\/m\/rosa\/a1\/story'/);
  assert.match(story.text, /Download story/);
  assert.match(story.text, /Story UI/);
  // another format a PC sent up: its tab after Story, its own shape, no Instagram overlay, its Download
  await env.DB.prepare("INSERT INTO post_formats (client, slot_id, ratio, r2_key, sha, size, created_at) VALUES ('rosa', 'a1', '16x9', 'rosa/a1/w.mp4', NULL, 1, 0)").run();
  const tabs = await call("GET", "/rosa/v/a1");
  assert.match(tabs.text, /class='on'>Reel<\/a><a href='\/rosa\/v\/a1\?as=story' class=''>Story<\/a><a href='\/rosa\/v\/a1\?as=16x9' class=''>16:9<\/a><\/div>/);
  assert.match(tabs.text, /Download reel/);
  const wide = await call("GET", "/rosa/v/a1?as=16x9");
  assert.match(wide.text, /<a href='\/rosa\/v\/a1\?as=16x9' class='on'>16:9<\/a>/);
  assert.match(wide.text, /style='aspect-ratio:16\/9' src='\/m\/rosa\/a1\/video-16x9'/);
  assert.match(wide.text, /href='\/m\/rosa\/a1\/video-16x9\?dl=1' download>.*Download 16:9<\/a>/);
  assert.doesNotMatch(wide.text, /Reel UI|Download reel/);
  assert.match(wide.text, /Generate new version/);
  assert.match((await call("GET", "/rosa/v/a1?as=1x1")).text, /Download reel/); // a format that is not there: the reel
  await env.DB.prepare("UPDATE posts SET story_key = NULL WHERE slot_id = 'a1'").run();
  const noStory = await call("GET", "/rosa/v/a1");
  assert.match(noStory.text, /class='on'>Reel<\/a><a href='\/rosa\/v\/a1\?as=16x9' class=''>16:9<\/a><\/div>/); // no story cut: Reel and the format
  await env.DB.prepare("DELETE FROM post_formats").run();
  const live = await call("GET", "/rosa/v/p1");
  assert.match(live.text, /https:\/\/instagram\.com\/reel\/m1/);
  assert.doesNotMatch(live.text, /\/m\/rosa\/p1\/video/);
  assert.doesNotMatch(live.text, /Save text/);
  assert.match(live.text, /Remove from Instagram/);
  assert.equal((await call("GET", "/rosa/v/nope")).status, 404);
  // a video still on a PC says so
  await waiting("h1");
  await env.DB.prepare("INSERT INTO media (client, slot_id, host, path) VALUES ('rosa', 'h1', 'pc-a', '/x/video.mp4')").run();
  assert.match((await call("GET", "/rosa/v/h1")).text, /on pc-a/);
  assert.match((await call("GET", "/rosa/v/h1/qa")).text, /qa\.md\) is on pc-a/);
});

test("approve: the next free slot, a planned slot kept, a passed or taken one refused", async () => {
  const r = await call("POST", "/rosa/v/a1/decide", { form: { action: "approve", notes: "" } });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("Location"), "/rosa/v/a1");
  let row = await post("a1");
  assert.equal(row.state, "APPROVED");
  assert.ok(DEFAULT_SLOTS.includes(row.scheduled_at.slice(11, 16)), row.scheduled_at);
  assert.ok(Date.parse(row.scheduled_at) > Date.now());
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM jobs WHERE kind = 'upload' AND slot_id = 'a1'").first()).n, 0); // the file is in R2 already
  assert.match((await call("GET", "/rosa")).text, /Scheduled/);
  // planned slot kept, however far
  await waiting("a2", { scheduled_at: "2099-01-05T18:30:00+00:00" });
  await env.DB.prepare("INSERT INTO media (client, slot_id, host, path, sha, size) VALUES ('rosa', 'a2', 'pc-a', 'video.mp4', NULL, 1)").run(); // its video is on a PC
  await call("POST", "/rosa/v/a2/decide", { form: { action: "approve" } });
  row = await post("a2");
  assert.equal(row.state, "APPROVED");
  assert.equal(row.scheduled_at, "2099-01-05T18:30:00+00:00");
  assert.equal((await env.DB.prepare("SELECT payload FROM jobs WHERE kind = 'upload' AND slot_id = 'a2'").first()).payload, null); // a host sends the file up
  // passed: refused, the operator reschedules
  await waiting("a3", { scheduled_at: "2020-01-01T06:30:00+00:00", file: true });
  const passed = await call("POST", "/rosa/v/a3/decide", { form: { action: "approve" } });
  assert.equal(passed.status, 409);
  assert.match(passed.headers.get("Content-Type"), /text\/html/); // a page with the reason and a way back, not JSON
  assert.match(passed.text, /its slot has passed/);
  assert.match(passed.text, /href='\/rosa\/v\/a3'/);
  assert.equal((await post("a3")).state, "NEEDS_APPROVAL");
  // taken by a2
  await waiting("a4", { scheduled_at: "2099-01-05T18:30:00+00:00", file: true });
  const taken = await call("POST", "/rosa/v/a4/decide", { form: { action: "approve" } });
  assert.equal(taken.status, 409);
  assert.match(taken.text, /its slot is taken/);
  // an unslotted video takes the slot the page showed
  await waiting("a5", { file: true });
  const shown = /datetime="([^"]+)"/.exec((await call("GET", "/rosa/v/a5")).text)[1];
  await call("POST", "/rosa/v/a5/decide", { form: { action: "approve" } });
  assert.equal(Date.parse((await post("a5")).scheduled_at), Date.parse(shown));
});

test("reject needs a note and asks a PC for the re-render; revoke takes the approval back", async () => {
  await waiting("r1", { meta: { film: { engine: "html" } } });
  assert.equal((await call("POST", "/rosa/v/r1/decide", { form: { action: "reject", notes: " " } })).status, 400);
  assert.equal((await call("POST", "/rosa/v/r1/decide", { form: { action: "reject", notes: "faster please" } })).status, 303);
  assert.equal((await post("r1")).state, "REJECTED");
  await call("POST", "/rosa/v/r1/decide", { form: { action: "reject", notes: "faster please" } }); // a double click: the same open job
  const jobs = (await env.DB.prepare("SELECT * FROM jobs WHERE kind = 'revise' AND slot_id = 'r1'").all()).results;
  assert.equal(jobs.length, 1);
  const job = jobs[0];
  assert.deepEqual(JSON.parse(job.payload), { argv: ["spine.revise", "run", "rosa", "r1"], notes: "faster please" });
  assert.equal(job.by, 1);
  await waiting("r2", { meta: { upload: "x.mp4" } }); // no film to edit: refused, not silently REJECTED
  const refused = await call("POST", "/rosa/v/r2/decide", { form: { action: "reject", notes: "faster" } });
  assert.equal(refused.status, 409);
  assert.match(refused.text, /class='banner stop' role=alert>Not done: this video has no film a note can edit/); // on the video page itself
  assert.match(refused.text, /class=vpage/);
  const gone = await call("POST", "/rosa/v/nope/decide", { form: { action: "reject", notes: "faster" } }); // no such video: the error page, not the API's JSON
  assert.equal(gone.status, 404);
  assert.doesNotMatch(gone.text, /^\s*\{/);
  assert.match(gone.text, /<html|<!doctype/i);
  assert.equal((await post("r2")).state, "NEEDS_APPROVAL");
  assert.match((await call("GET", "/rosa/v/r1")).text, /waiting for a PC/);
  assert.match((await call("GET", "/rosa")).text, /Re-rendering/); // queued counts: app.py wrote "running" on fork
  assert.equal((await call("POST", "/rosa/v/a1/decide", { form: { action: "revoke" } })).status, 303);
  assert.equal((await post("a1")).state, "NEEDS_APPROVAL");
  await call("POST", "/rosa/v/a1/decide", { form: { action: "approve" } });
});

test("a PC's own render shows as rendering with no buttons; when it fails there is nothing to re-run", async () => {
  await waiting("pc1", { meta: { film: { engine: "html" } }, file: true });
  const ins = (state, until) => env.DB.prepare("INSERT INTO jobs (kind, client, slot_id, payload, state, holder, until, created_at, updated_at) VALUES ('pc', 'rosa', 'pc1', ?, ?, 'pc-a', ?, 1, 1)")
    .bind(JSON.stringify({ notes: "voice re-made, film rebuilt" }), state, until).run();
  await ins("running", Date.now() + 60_000);
  let page = (await call("GET", "/rosa/v/pc1")).text;
  assert.match(page, /Rendering the new version/);
  assert.match(page, /voice re-made, film rebuilt/);
  assert.doesNotMatch(page, /value=approve/);
  assert.equal((await call("POST", "/rosa/v/pc1/decide", { form: { action: "generate" } })).status, 409);
  await env.DB.prepare("UPDATE jobs SET until = ? WHERE kind = 'pc'").bind(Date.now() - 1).run();   // its PC went quiet: not stuck busy
  assert.match((await call("GET", "/rosa/v/pc1")).text, /value=approve/);
  await env.DB.prepare("UPDATE jobs SET state = 'failed', result = '\"render crashed\"' WHERE kind = 'pc'").run();
  page = (await call("GET", "/rosa/v/pc1")).text;
  assert.match(page, /Re-render failed/);
  assert.match(page, /<span class='tag need fail'>Failed<\/span>/);
  assert.doesNotMatch(page, /value=retry/);
  await call("POST", "/rosa/v/pc1/decide", { form: { action: "retry" } });
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM jobs WHERE slot_id = 'pc1'").first()).n, 1);   // nothing queued
});

test("QA failed twice reads QA failed, not Needs approval, and can still be approved", async () => {
  await waiting("qf1", { file: true });
  await env.DB.prepare("UPDATE posts SET state = 'NEEDS_INPUT' WHERE slot_id = 'qf1'").run();
  const page = (await call("GET", "/rosa/v/qf1")).text;
  assert.match(page, /<span class='tag need fail'>QA failed<\/span>/);
  assert.doesNotMatch(page, />Needs approval</);
  assert.match(page, /value=approve/);
  assert.match((await call("GET", "/rosa")).text, /href='\/rosa\/v\/qf1'>(?:(?!<\/a>).)*QA failed/s);
});

test("a failed publish says it was not published, and goes back on the schedule: the next free slot, never now", async () => {
  await waiting("pf1", { file: true, scheduled_at: "2020-01-01T06:30:00+00:00" });
  for (const st of ["APPROVED", "QUEUED", "PUBLISHING"]) await setState(ctx(), "pf1", st, null, {});
  await setState(ctx(), "pf1", "FAILED", "Graph 500: try later", {});
  const page = (await call("GET", "/rosa/v/pf1")).text;
  assert.match(page, /<span class='tag need fail'>Publish failed<\/span>/);
  assert.match(page, /<h2>This video was not published<\/h2>/);
  assert.match(page, /It was due <time datetime="2020-01-01T06:30:00\.000Z">/);
  assert.match(page, /Graph 500: try later/);
  assert.match(page, /name=action value=retry_publish>(?:(?!<\/button>).)*<span>Schedule it for <time datetime="([^"]+)">/s);
  assert.match(page, /Nothing goes out now/);
  assert.doesNotMatch(page, /Try again|goes out now\./);
  assert.doesNotMatch(page, /value=approve/);
  const shown = Date.parse(page.match(/Schedule it for <time datetime="([^"]+)">/)[1]);
  assert.equal((await call("POST", "/rosa/v/a2/decide", { form: { action: "retry_publish" } })).status, 409); // not failed
  const before = Date.now();
  assert.equal((await call("POST", "/rosa/v/pf1/decide", { form: { action: "retry_publish" } })).status, 303);
  const row = await post("pf1");
  assert.equal(row.state, "QUEUED");
  // its time had passed: a publishing slot still ahead, the one the button named; not now
  assert.ok(Date.parse(row.scheduled_at) > before);
  assert.ok(DEFAULT_SLOTS.includes(row.scheduled_at.slice(11, 16)));
  assert.equal(Date.parse(row.scheduled_at), shown);
  const taken = (await env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE client = 'rosa' AND scheduled_at = ?").bind(row.scheduled_at).first()).n;
  assert.equal(taken, 1); // no other video holds that time
});

test("posted by hand reads Post by hand, with Link and no Approve", async () => {
  await waiting("mh1", { file: true });
  await setState(ctx(), "mh1", "MANUAL_HANDOFF", "Graph refused it twice", {});
  const page = (await call("GET", "/rosa/v/mh1")).text;
  assert.match(page, /<span class='tag need'>Post by hand<\/span>/);
  assert.match(page, /Graph refused it twice/);
  assert.match(page, /href='\/rosa\/v\/mh1\/byhand'/);
  assert.doesNotMatch(page, /value=approve/);
  assert.doesNotMatch(page, /value=reject/); // no film a note can edit
  await env.DB.prepare("UPDATE post_files SET text = ? WHERE slot_id = 'mh1' AND name = 'meta.json'").bind(JSON.stringify({ film: { engine: "html" } })).run();
  assert.match((await call("GET", "/rosa/v/mh1")).text, /value=reject/); // Edit sends it back with notes
  assert.equal((await call("POST", "/rosa/v/mh1/decide", { form: { action: "reject", notes: "another song" } })).status, 303);
  assert.equal((await post("mh1")).state, "REJECTED");
});

test("a made video with no file anywhere reads Waiting for the file, and Approve is refused", async () => {
  await waiting("nf1");
  const page = (await call("GET", "/rosa/v/nf1")).text;
  assert.match(page, /<span class='tag busy'>Waiting for the file<\/span>/);
  assert.doesNotMatch(page, /value=approve/);
  assert.match((await call("GET", "/rosa")).text, /href='\/rosa\/v\/nf1'>(?:(?!<\/a>).)*Waiting for the file/s);
  const r = await call("POST", "/rosa/v/nf1/decide", { form: { action: "approve" } });
  assert.equal(r.status, 409);
  assert.match(r.text, /not online yet/);
  assert.equal((await post("nf1")).state, "NEEDS_APPROVAL");
  await env.DB.prepare("INSERT INTO media (client, slot_id, host, path, sha, size) VALUES ('rosa', 'nf1', 'pc-a', 'video.mp4', NULL, 1)").run();
  assert.match((await call("GET", "/rosa/v/nf1")).text, /value=approve/); // on a PC: approvable, it is sent up on approve
});

test("a video still being made reads In production with no buttons, even when a newer job failed", async () => {
  await waiting("mk1", { meta: { film: { engine: "html" } }, file: true });
  const ins = (kind, state) => env.DB.prepare("INSERT INTO jobs (kind, client, slot_id, payload, state, holder, until, created_at, updated_at) VALUES (?, 'rosa', 'mk1', '{}', ?, 'pc-a', ?, 1, 1)")
    .bind(kind, state, Date.now() + 60_000).run();
  await ins("produce", "running");
  await ins("revise", "failed");   // newer, cancelled
  const page = (await call("GET", "/rosa/v/mk1")).text;
  assert.match(page, /<span class='tag busy'>In production<\/span>/);
  assert.doesNotMatch(page, /value=approve|value=retry|class='tag need fail'/);
  assert.match((await call("GET", "/rosa")).text, /href='\/rosa\/v\/mk1'>(?:(?!<\/a>).)*In production/s);
});

test("the caption and first comment edit until PUBLISHING, then CAPTION_LOCKED", async () => {
  const r = await call("POST", "/rosa/v/a1/decide", { form: { action: "caption", caption: "new text\r\n\r\nline two " } });
  assert.equal(r.status, 303);
  assert.equal(await file("a1", "caption.txt"), "new text\n\nline two\n");
  assert.equal((await call("POST", "/rosa/v/a1/decide", { form: { action: "first_comment", first_comment: "Which spot next?" } })).status, 303);
  assert.equal(await file("a1", "first_comment.txt"), "Which spot next?\n");
  assert.equal((await call("POST", "/rosa/v/a1/decide", { form: { action: "caption", caption: "x".repeat(2201) } })).status, 400);
  await setState(ctx(), "a1", "QUEUED", null, {});
  await setState(ctx(), "a1", "PUBLISHING", null, {});
  const locked = await call("POST", "/rosa/v/a1/decide", { form: { action: "caption", caption: "x" } });
  assert.equal(locked.status, 409);
  assert.match(locked.text, /too late/);
  assert.equal((await call("POST", "/rosa/v/a1/decide", { form: { action: "revoke" } })).status, 409);
  assert.match((await call("GET", "/rosa/v/a1")).text, /Publishing…/);
});

test("publish now moves the slot to now and queues it; pause and resume", async () => {
  await waiting("n1", { file: true });
  assert.equal((await call("POST", "/rosa/v/n1/decide", { form: { action: "publish_now" } })).status, 409); // approve it first
  assert.equal((await call("POST", "/rosa/v/a2/decide", { form: { action: "publish_now" } })).status, 303);
  let row = await post("a2");
  assert.equal(row.state, "QUEUED");
  assert.ok(Date.parse(row.scheduled_at) <= Date.now());
  assert.match((await call("GET", "/rosa/v/a2")).text, /Publishing…/); // due: the cron's within the minute
  await env.DB.prepare("UPDATE posts SET scheduled_at = '2099-01-05T06:30:00+00:00' WHERE slot_id = 'a2'").run();
  assert.equal((await call("POST", "/rosa/v/a2/decide", { form: { action: "pause" } })).status, 303);
  assert.equal((await post("a2")).state, "PAUSED");
  assert.match((await call("GET", "/rosa/v/a2")).text, /On hold/);
  assert.equal((await call("POST", "/rosa/v/a2/decide", { form: { action: "resume" } })).status, 303);
  row = await post("a2");
  assert.equal(row.state, "QUEUED");
  assert.equal(row.scheduled_at, "2099-01-05T06:30:00+00:00"); // not late: the slot stands
  assert.equal((await call("POST", "/rosa/v/a2/decide", { form: { action: "resume" } })).status, 409);
  // a custom time in the browser's zone (tz = minutes behind UTC, as getTimezoneOffset gives it)
  assert.equal((await call("POST", "/rosa/v/a2/decide", { form: { action: "custom", at: "2031-05-04T09:17", tz: "-120" } })).status, 303);
  assert.equal((await post("a2")).scheduled_at, "2031-05-04T07:17:00+00:00");
  assert.equal((await call("POST", "/rosa/v/a2/decide", { form: { action: "custom", at: "2001-01-01T00:00", tz: "0" } })).status, 400);
  assert.equal((await call("POST", "/rosa/v/a2/decide", { form: { action: "custom", at: "2031-05-04T09:17", tz: "" } })).status, 400); // no zone from the browser: not UTC by default
  assert.equal((await call("POST", "/rosa/v/n1/decide", { form: { action: "custom", at: "2031-05-04T07:17", tz: "0" } })).status, 409); // a2 holds it
});

test("the AI label and the replies override live in meta.json", async () => {
  await waiting("l1");
  assert.equal((await call("POST", "/rosa/v/l1/ailabel", { form: { value: "1" } })).status, 303);
  assert.equal((await meta("l1")).is_ai_generated, true);
  assert.match((await call("GET", "/rosa/v/l1")).text, /toggle on'[^>]*aria-label='AI label'/);
  await call("POST", "/rosa/v/l1/ailabel", { form: { value: "0" } });
  assert.equal((await meta("l1")).is_ai_generated, false);
  assert.equal((await meta("l1")).title, "Video l1"); // the rest of meta.json stays
  assert.equal((await call("POST", "/rosa/v/a1/ailabel", { form: { value: "1" } })).status, 409); // PUBLISHING
  assert.equal((await call("POST", "/rosa/v/l1/replies", { form: { comments: "1" } })).status, 400); // custom first
  await call("POST", "/rosa/v/l1/replies", { form: { custom: "1" } });
  await call("POST", "/rosa/v/l1/replies", { form: { comments: "1" } });
  assert.deepEqual((await meta("l1")).replies, { custom: true, comments: true, dm: false });
});

test("a week's video its plan job could not make shows Failed, with a Re-run that makes it from its brief", async () => {
  await waiting("wf1", { state: "SCRIPTED" });
  await waiting("wf2", { state: "SCRIPTED" });
  const plan = (failed) => env.DB.prepare("INSERT INTO jobs (kind, client, payload, state, result, created_at, updated_at) VALUES ('plan', 'rosa', ?, 'done', ?, 1, 1)")
    .bind(JSON.stringify({ argv: ["spine.week", "prepare", "rosa", "2099-W03"] }), JSON.stringify({ returncode: 0, failed })).run();
  await plan([{ slot: "wf1", error: "claude failed: You've hit your 5-hour limit" }]);
  const page = await call("GET", "/rosa/v/wf1");
  assert.match(page.text, /<span class='tag need fail'>Failed<\/span>/);
  assert.match(page.text, /Making it failed/);
  assert.match(page.text, /5-hour limit/);
  assert.doesNotMatch((await call("GET", "/rosa/v/wf2")).text, /Making it failed/); // made fine: still in production
  await call("POST", "/rosa/v/wf1/decide", { form: { action: "retry" } });
  const job = await env.DB.prepare("SELECT * FROM jobs WHERE kind = 'produce' AND slot_id = 'wf1'").first();
  assert.deepEqual(JSON.parse(job.payload), { argv: ["spine.manual", "produce", "rosa", "wf1"], from_brief: true });
  assert.equal(job.state, "queued");
  assert.match((await call("GET", "/rosa/v/wf1")).text, /In production/); // the re-run is newer than the plan
  await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE id = ?").bind(job.id).run();
  await setState(ctx(), "wf1", "RENDERED", null, {});
  await setState(ctx(), "wf1", "QA", null, {});
  await setState(ctx(), "wf1", "NEEDS_APPROVAL", null, {});
  assert.doesNotMatch((await call("GET", "/rosa/v/wf1")).text, /Making it failed/);
  // a newer plan of the same week is remaking wf2: the older plan's failure no longer counts
  await plan([{ slot: "wf2", error: "boom" }]);
  assert.match((await call("GET", "/rosa/v/wf2")).text, /Making it failed/);
  const again = (state) => env.DB.prepare("INSERT INTO jobs (kind, client, payload, state, created_at, updated_at) VALUES ('plan', 'rosa', ?, ?, 2, 2)")
    .bind(JSON.stringify({ argv: ["spine.week", "prepare", "rosa", "2099-W03"] }), state).run();
  await again("failed"); // a newer plan that failed remade nothing
  assert.match((await call("GET", "/rosa/v/wf2")).text, /Making it failed/);
  await again("running");
  assert.doesNotMatch((await call("GET", "/rosa/v/wf2")).text, /Making it failed/);
  await env.DB.prepare("DELETE FROM jobs WHERE kind = 'plan' AND json_extract(payload, '$.argv[3]') = '2099-W03'").run();
});

test("Generate New, the formats and the caption writer are jobs with the argv a host allows", async () => {
  await waiting("g1");
  const r = await call("POST", "/rosa/v/g1/decide", { form: { action: "generate", prompt: "lead with the swell map", engine: "remotion" } });
  assert.equal(r.status, 303);
  assert.equal((await post("g1")).state, "SCRIPTED");
  const job = await env.DB.prepare("SELECT * FROM jobs WHERE kind = 'produce' AND slot_id = 'g1'").first();
  assert.deepEqual(JSON.parse(job.payload), { argv: ["spine.manual", "produce", "rosa", "g1"], prompt: "lead with the swell map", engine: "remotion" });
  assert.equal(job.by, 1);
  assert.equal(job.state, "queued");
  const m = await meta("g1");
  assert.equal(m.engine_choice, "remotion");
  assert.equal(m.source, "prompt");
  assert.equal((await call("POST", "/rosa/v/g1/decide", { form: { action: "generate", prompt: "again" } })).status, 409); // already being made
  await waiting("g2");
  assert.equal((await call("POST", "/rosa/v/g2/decide", { form: { action: "generate", prompt: " " } })).status, 400); // nothing to make
  assert.match((await call("GET", "/rosa")).text, /In production/);
  assert.equal((await call("POST", "/rosa/v/g1/delete")).status, 409); // a job is open for it
  // a failed job shows its error and offers a re-run
  await env.DB.prepare("UPDATE jobs SET state = 'failed', result = ?, holder = 'pc-a' WHERE id = ?").bind(JSON.stringify("exit 1: boom"), job.id).run();
  await setState(ctx(), "g1", "RENDERED", null, {});
  await setState(ctx(), "g1", "QA", null, {});
  await setState(ctx(), "g1", "NEEDS_APPROVAL", null, {});
  const page = await call("GET", "/rosa/v/g1");
  assert.match(page.text, /Making it failed/);
  assert.match(page.text, /boom/);
  assert.match(page.text, /value=retry/);
  assert.match(page.text, /<span class='tag need fail'>Failed<\/span>/);   // a failed run reads Failed, red, not Needs approval
  assert.match((await call("GET", "/rosa")).text, /<a class=vid data-cls='need' href='\/rosa\/v\/g1'>(?:(?!<\/a>).)*<span class='tag need fail'>Failed<\/span>/s);   // still under Needs approval
  await call("POST", "/rosa/v/g1/decide", { form: { action: "retry" } });
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM jobs WHERE kind = 'produce' AND slot_id = 'g1' AND state = 'queued'").first()).n, 1);
  // a newer revise that failed (or was cancelled) does not hide the produce job still making it
  await env.DB.prepare("INSERT INTO jobs (kind, client, slot_id, state, payload, created_at, updated_at) VALUES ('revise', 'rosa', 'g1', 'failed', '{}', 1, 1)").run();
  const busyPage = (await call("GET", "/rosa/v/g1")).text;
  assert.match(busyPage, /<span class='tag busy'>In production<\/span>/);
  assert.doesNotMatch(busyPage, /value=approve|value=retry|value=generate/);   // no buttons while it is being made
  await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE slot_id = 'g1'").run();
  await call("POST", "/rosa/v/g1/formats", { form: { r: "4x5" } });
  const f = await env.DB.prepare("SELECT payload FROM jobs WHERE kind = 'formats' AND slot_id = 'g1'").first();
  assert.deepEqual(JSON.parse(f.payload), { argv: ["spine.formats", "make", "rosa", "g1", "4x5"] });
  await OPS.set_files(ctx(), { slot_id: "g1", files: { "caption.txt": "" } });
  await env.DB.prepare("INSERT INTO media (client, slot_id, host, path) VALUES ('rosa', 'g1', 'pc-a', '/x')").run();
  await call("POST", "/rosa/v/g1/decide", { form: { action: "gencaption" } });
  const c = await env.DB.prepare("SELECT payload FROM jobs WHERE kind = 'caption' AND slot_id = 'g1'").first();
  assert.deepEqual(JSON.parse(c.payload), { argv: ["spine.caption", "write", "rosa", "g1"] });
  assert.match((await call("GET", "/rosa/v/g1")).text, /Writing the post text/);
  // Prepare next week: one plan job, asked twice
  await call("POST", "/rosa/week", { form: { week: "2031-W10", instructions: "airy", engine: "html" } });
  await call("POST", "/rosa/week", { form: { week: "2031-W10", instructions: "airy", engine: "html" } });
  const plans = (await env.DB.prepare("SELECT payload, by FROM jobs WHERE kind = 'plan'").all()).results;
  assert.equal(plans.length, 1);
  assert.deepEqual(JSON.parse(plans[0].payload), { argv: ["spine.week", "prepare", "rosa", "2031-W10"], instructions: "airy", engine: "html" });
  // the "Prepare automatically" switch: grants.week_prep.auto, no plan job
  await call("POST", "/rosa/week", { form: { action: "auto", value: "1" } });
  const g = JSON.parse((await env.DB.prepare("SELECT grants FROM clients WHERE id = 'rosa'").first()).grants);
  assert.equal(g.week_prep.auto, true);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM jobs WHERE kind = 'plan'").first()).n, 1);
});

test("delete drops the R2 objects and the rows; a live video cannot be deleted", async () => {
  await waiting("d1", { file: true });
  const r = await call("POST", "/rosa/v/d1/delete");
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("Location"), "/rosa");
  assert.equal(await post("d1"), null);
  assert.equal(await file("d1", "caption.txt"), undefined);
  assert.equal(await env.MEDIA.head("rosa/d1/v.mp4"), null);
  assert.equal(await env.MEDIA.head("rosa/d1/c.jpg"), null);
  assert.equal((await call("POST", "/rosa/v/p1/delete")).status, 409);
  assert.equal((await call("POST", "/rosa/v/zzz/delete")).status, 404);
});

test("remove live: the Graph DELETE, journaled, REMOVED; already gone counts as removed", async () => {
  script.push({ body: { success: true } });
  let r = await node("POST", "/rosa/v/p1/remove", {});
  assert.equal(r.status, 303);
  assert.equal(calls.at(-1).method, "DELETE");
  assert.match(calls.at(-1).url, /\/m1\?access_token=tok$/);
  assert.equal((await post("p1")).state, "REMOVED");
  const j = await env.DB.prepare("SELECT intent, outcome, by FROM journal WHERE target = 'p1' AND action = 'meta.media.delete'").first();
  assert.deepEqual([JSON.parse(j.intent), JSON.parse(j.outcome), j.by], [{ media: "m1" }, { success: true }, 1]);
  // taken down by hand in the app: Meta answers 100/33 to the delete and to a lookup
  await waiting("p2");
  for (const s of ["APPROVED", "QUEUED", "PUBLISHING"]) await setState(ctx(), "p2", s, null, {});
  await setState(ctx(), "p2", "PUBLISHED", null, { ig_media_id: "m2", published_at: iso(Date.now()) });
  const gone = { status: 400, body: { error: { code: 100, error_subcode: 33, message: "does not exist" } } };
  script.push(gone, gone);
  r = await node("POST", "/rosa/v/p2/remove", {});
  assert.equal(r.status, 303);
  assert.equal((await post("p2")).state, "REMOVED");
  // a refusal that is not "gone" leaves it live
  await waiting("p3");
  for (const s of ["APPROVED", "QUEUED", "PUBLISHING"]) await setState(ctx(), "p3", s, null, {});
  await setState(ctx(), "p3", "PUBLISHED", null, { ig_media_id: "m3", published_at: iso(Date.now()) });
  script.push({ status: 400, body: { error: { code: 10, message: "no permission" } } }, { body: { id: "m3" } });
  r = await node("POST", "/rosa/v/p3/remove", {});
  assert.equal(r.status, 409);
  assert.equal((await post("p3")).state, "PUBLISHED");
  assert.equal((await node("POST", "/rosa/v/n1/remove", {})).status, 409); // not live
  assert.equal(script.length, 0);
});

test("a removed video says Removed, in grey, and is never drawn or counted as live: its page, the Overview, the calendar", async () => {
  // p1 and p2 were taken down above; p3 is still on Instagram
  const page = await call("GET", "/rosa/v/p1");
  assert.equal(page.status, 200);
  assert.match(page.text, /<span class='tag gone'>Removed<\/span>/);
  assert.doesNotMatch(page.text, /<span class='tag live'>/);
  assert.match(page.text, /Removed from Instagram/);
  assert.match(page.text, /\.tag\.gone\{background:#DCDCDC;color:var\(--ink2\)\}/); // grey, not the live tag's black and lime
  const live = await call("GET", "/rosa/v/p3");
  assert.match(live.text, /<span class='tag live'>Live<\/span> &nbsp;since /); // a live video is as before
  assert.doesNotMatch(live.text, /<span class='tag gone'>/);

  const home = await call("GET", "/rosa");
  assert.match(home.text, /<a class=vid data-cls='gone' href='\/rosa\/v\/p1'>(?:(?!<\/a>).)*<span class='tag gone'>Removed<\/span>(?:(?!<\/a>).)*<p>Removed from Instagram<\/p><\/a>/s);
  assert.match(home.text, /<a class=vid data-cls='live' href='\/rosa\/v\/p3'>(?:(?!<\/a>).)*<span class='tag live'>Live<\/span>/s);
  const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE client = 'rosa' AND state IN ('PUBLISHED', 'MEASURING', 'ANALYZED')").first()).n;
  assert.ok(n >= 1 && n <= 8);
  assert.match(home.text, new RegExp(`<button type=button data-f='live' class=''>Live<i>${n}</i></button>`)); // the Live filter counts neither p1 nor p2
  assert.doesNotMatch(home.text, /data-cls='live' href='\/rosa\/v\/p[12]'/);

  const week = await call("GET", "/rosa/calendar"); // p2 went out, and came down, a moment ago
  assert.match(week.text, /<a class='cell' data-cls='gone' href='\/rosa\/v\/p2'(?:(?!<\/a>).)*<span class='tag gone'>Removed<\/span>/s);
  const month = await call("GET", "/rosa/calendar?view=month");
  assert.match(month.text, /<a class='cell mini' data-cls='gone' href='\/rosa\/v\/p2'(?:(?!<\/a>).)*<span class='mdot gone'><\/span>/s);
  assert.doesNotMatch(month.text, /data-cls='live' href='\/rosa\/v\/p2'/);
  assert.match(month.text, /\.mdot\.gone\{background:#9A9A9A\}/);
});

test("link by hand: the recent unlinked reels, the best match, then PUBLISHED and MEASURING", async () => {
  await waiting("b1");
  await OPS.set_files(ctx(), { slot_id: "b1", files: { "caption.txt": "Morning glass at Shonan with the whole crew" } });
  const list = { body: { data: [
    { id: "m1", caption: "linked already", timestamp: "2030-01-01T06:31:00+0000", permalink: "https://instagram.com/reel/m1" },
    { id: "m9", caption: "Glass morning, whole crew at Shonan", timestamp: "2030-01-02T06:31:00+0000", permalink: "https://instagram.com/reel/m9", thumbnail_url: "https://cdn/t.jpg" },
    { id: "m8", caption: "Other", timestamp: "2030-01-03T06:31:00+0000", permalink: "https://instagram.com/reel/m8" },
  ] } };
  script.push(list);
  let r = await node("GET", "/rosa/v/b1/byhand");
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.text, /value='m1'/); // p1's
  assert.match(r.text, /value='m9'/);
  assert.match(r.text, /value='m9'[\s\S]*Best match|Best match[\s\S]*value='m9'/);
  assert.match(calls.at(-1).url, /\/178\/media\?/);
  script.push(list);
  assert.equal((await node("POST", "/rosa/v/b1/byhand", { media: "m7" })).status, 400);
  script.push(list);
  r = await node("POST", "/rosa/v/b1/byhand", { media: "m9" });
  assert.equal(r.status, 303);
  const row = await post("b1");
  assert.equal(row.state, "MEASURING");
  assert.equal(row.ig_media_id, "m9");
  assert.equal(row.permalink, "https://instagram.com/reel/m9");
  assert.equal(row.published_at, "2030-01-02T06:31:00+00:00");
  assert.equal((await node("POST", "/rosa/v/b1/byhand", { media: "m9" })).status, 303); // a double click: nothing to do
  assert.match((await node("GET", "/rosa/v/b1/byhand")).text, /already published/);
  // Meta down: the page says so
  await waiting("b2");
  script.push({ status: 500, body: { error: { code: 1, message: "down" } } });
  assert.match((await node("GET", "/rosa/v/b2/byhand")).text, /Could not reach Instagram/);
  assert.equal(script.length, 0);
});

test("/m/<client>/<slot>/video streams for a member with the cookie, 401 without, and seeks", async () => {
  await waiting("v1", { file: true });
  const r = await call("GET", "/m/rosa/v1/video");
  assert.equal(r.status, 200);
  assert.equal(r.text, "not really mp4");
  assert.equal(r.headers.get("Content-Type"), "video/mp4");
  assert.equal(r.headers.get("Accept-Ranges"), "bytes");
  assert.equal((await call("GET", "/m/rosa/v1/video", { as: null })).status, 401);
  assert.equal((await call("GET", "/m/rosa/v1/video", { as: 2 })).status, 403);
  assert.equal((await call("GET", "/m/rosa/v1/cover")).text, "jpg");
  assert.equal((await call("PUT", "/m/rosa/v1/video")).status, 404); // GET only here; PUT is the API's
  const part = await call("GET", "/m/rosa/v1/video", { headers: { Range: "bytes=4-9" } });
  assert.equal(part.status, 206);
  assert.equal(part.text, "really");
  assert.equal(part.headers.get("Content-Range"), "bytes 4-9/14");
  const tail = await call("GET", "/m/rosa/v1/video", { headers: { Range: "bytes=-100" } }); // a suffix longer than the file: the whole file, never a negative start
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get("Content-Range"), "bytes 0-13/14");
  assert.equal(tail.headers.get("Content-Length"), "14");
  const past = await call("GET", "/m/rosa/v1/video", { headers: { Range: "bytes=20-" } }); // a start past the end: 416, never "bytes 20-19"
  assert.equal(past.status, 416);
  assert.equal(past.headers.get("Content-Range"), "bytes */14");
  const odd = await call("GET", "/m/rosa/v1/video", { headers: { Range: "bytes=abc" } }); // not a range: the whole file, as a plain GET
  assert.equal(odd.status, 200);
  assert.equal(odd.headers.get("Content-Length"), "14");
  const back = await call("GET", "/m/rosa/v1/video", { headers: { Range: "bytes=5-2" } }); // an end before the start: not a range either
  assert.equal(back.status, 200);
  assert.equal(back.headers.get("Content-Length"), "14");
  assert.equal((await call("GET", "/m/rosa/v1/video", { headers: { Range: "bytes=-0" } })).status, 416); // an empty suffix: nothing to give
  assert.equal(part.headers.get("Content-Length"), "6");
});

test("music: app.py's card, Library and Instagram; a pick is a track job a PC mixes; locked once going out", async () => {
  await waiting("mu1", { file: true });
  await env.MEDIA.put("rosa/music/tracks.json", JSON.stringify({ ig_queries: [], tracks: [
    { id: "lib1", title: "Old Steel", artist: "AlexGrohl", mood: "blues rock", duration: 125, file: "old-steel.mp3" },
  ] }));
  await env.MEDIA.put("rosa/music/old-steel.mp3", "mp3bytes");
  let r = await call("GET", "/rosa/v/mu1");
  assert.match(r.text, /<section class=card id=music><div class=row><h2>Music<\/h2><div class=seg><a href='\/rosa\/v\/mu1' class='on'>Library<\/a><a href='\/rosa\/v\/mu1\?music=ig' class=''>Instagram<\/a>/);
  assert.match(r.text, /data-src='\/rosa\/track\/lib1'[\s\S]*<b>Old Steel<\/b><small>AlexGrohl · blues rock · 2:05<\/small><\/div><button class='btn sec' name=track value='lib1'>Use<\/button>/);
  const mp3 = await call("GET", "/rosa/track/lib1");
  assert.equal(mp3.status, 200);
  assert.equal(mp3.text, "mp3bytes");
  // the Instagram tab: the rows load after the page (?rows=1)
  r = await call("GET", "/rosa/v/mu1?music=ig");
  assert.match(r.text, /class=tracks data-wait/);
  const songs = { body: { audio: [
    { audio_id: "111", title: "A Big Mess", display_artist: "TrackTribe", duration_in_ms: 211000,
      download_url: "https://video-lga3-1.xx.fbcdn.net/a.m4a", cover_artwork_thumbnail_uri: "https://evil.example/c.jpg" },
    { audio_id: "x;y", title: "Not an id" },
  ] } };
  script.push(songs);
  r = await node("GET", "/rosa/v/mu1?music=ig&q=mess&rows=1");
  assert.match(calls.at(-1).url, /\/ig_audio\?[^ ]*search_query=mess/);
  assert.match(r.text, /<b>A Big Mess<\/b><small>TrackTribe · 3:31<\/small>/);
  assert.match(r.text, /data-src='https:\/\/video-lga3-1\.xx\.fbcdn\.net\/a\.m4a'/);
  assert.doesNotMatch(r.text, /evil\.example|Not an id/);
  assert.equal((await call("POST", "/rosa/v/mu1/track", { form: { src: "instagram", track: "ig:999" } })).status, 400); // never listed
  assert.equal((await call("POST", "/rosa/v/mu1/track", { form: { src: "instagram", track: "ig:111" } })).status, 303);
  const job = await env.DB.prepare("SELECT kind, payload FROM jobs WHERE slot_id = 'mu1' ORDER BY id DESC").first();
  assert.equal(job.kind, "track");
  assert.deepEqual(JSON.parse(job.payload), { slot: "mu1", track: { id: "ig:111", audio_id: "111", title: "A Big Mess", artist: "TrackTribe", cover: "", duration: 211, link: "", preview: "https://video-lga3-1.xx.fbcdn.net/a.m4a" } });
  r = await call("GET", "/rosa/v/mu1");
  assert.match(r.text, /<p class='hint igwait' style='margin:12px 0 0' role=status><i class=spin><\/i>Mixing &ldquo;A Big Mess&rdquo;/);
  assert.match(r.text, /name=track value='lib1' disabled>Use/); // one mix at a time
  // while it mixes: the cut dimmed, no controls, a spinner; no meta refresh, the page asks /mixing and reloads once
  assert.match(r.text, /<div class='frame mixing' id=frame><video playsinline /);
  assert.match(r.text, /class=mixspin role=status/);
  assert.match(r.text, /'\/mixing'/);
  assert.doesNotMatch(r.text, /http-equiv=refresh/);
  let mx = await call("GET", "/rosa/v/mu1/mixing");
  assert.deepEqual([mx.status, JSON.parse(mx.text)], [200, { open: true }]);
  await env.DB.prepare("UPDATE jobs SET state = 'done' WHERE slot_id = 'mu1' AND kind = 'track'").run();
  assert.deepEqual(JSON.parse((await call("GET", "/rosa/v/mu1/mixing")).text), { open: false });
  r = await call("GET", "/rosa/v/mu1");
  assert.match(r.text, /<div class=frame id=frame><video controls playsinline /);
  assert.doesNotMatch(r.text, /class=mixspin|'\/mixing'/);
  await env.DB.prepare("UPDATE jobs SET state = 'queued' WHERE slot_id = 'mu1' AND kind = 'track'").run();
  assert.equal((await call("POST", "/rosa/v/mu1/track", { form: { src: "file", track: "lib1" } })).status, 409);
  // a library pick, on another slot; an unknown one refused
  await waiting("mu3", { file: true });
  assert.equal((await call("POST", "/rosa/v/mu3/track", { form: { src: "file", track: "nope" } })).status, 400);
  assert.equal((await call("POST", "/rosa/v/mu3/track", { form: { src: "file", track: "lib1" } })).status, 303);
  const lib = await env.DB.prepare("SELECT payload FROM jobs WHERE slot_id = 'mu3' AND kind = 'track'").first();
  assert.deepEqual(JSON.parse(lib.payload).track, { id: "lib1", title: "Old Steel", artist: "AlexGrohl" });
  // going out: no change
  await waiting("mu2", { file: true });
  await env.DB.prepare("UPDATE posts SET state = 'PUBLISHING' WHERE slot_id = 'mu2'").run();
  assert.equal((await call("POST", "/rosa/v/mu2/track", { form: { src: "file", track: "lib1" } })).status, 409);
});

test("music: a pick takes the song from the newest list, whose download link is still live (w50-03)", async () => {
  await waiting("mu4", { file: true });
  const song = (preview) => ({ id: "ig:555", audio_id: "555", title: "Northfield", artist: "Yann Falquet", cover: "", duration: 256, link: "", preview });
  const old = await env.MEDIA.get("rosa/music/ig-cache.json").then((o) => (o ? o.text() : "{}"));
  await env.MEDIA.put("rosa/music/ig-cache.json", JSON.stringify({
    _error: null,   // not a list: skipped
    island: { at: Date.now() - 9 * 864e5, tracks: [song("https://x.fbcdn.net/expired.m4a")] },   // listed first, its link dead
    northfield: { at: Date.now(), tracks: [song("https://x.fbcdn.net/fresh.m4a")] },
  }));
  try {
    assert.equal((await call("POST", "/rosa/v/mu4/track", { form: { src: "instagram", track: "ig:555" } })).status, 303);
    const job = await env.DB.prepare("SELECT payload FROM jobs WHERE slot_id = 'mu4' AND kind = 'track'").first();
    assert.equal(JSON.parse(job.payload).track.preview, "https://x.fbcdn.net/fresh.m4a");
  } finally {
    await env.MEDIA.put("rosa/music/ig-cache.json", old);
  }
});

test("account: Disconnect forgets the client's Instagram, a member's own clients only", async () => {
  const before = await env.DB.prepare("SELECT token_enc, page_id, ig_user_id FROM clients WHERE id = 'rosa'").first();
  assert.ok(before.token_enc);
  const acct = (await call("GET", "/account")).text;
  assert.match(acct, />Reconnect<\/a>/);
  assert.match(acct, />Disconnect<\/button>/);
  assert.doesNotMatch(acct, /add a client in/); // the hint is an admin's
  assert.doesNotMatch(acct, /banner ok/);
  // the stored token is tried live: Meta can kill it with no notice
  script.push({ body: { id: "178" } });
  const ok = (await node("GET", "/account?connected=rosa")).text;
  assert.match(ok, /<div class='banner ok'><span><b>Connected<\/b>/); // back from Connect
  assert.match(ok, /@rosa\.surf · <i class=ok>Connected<\/i>/);
  assert.match(calls.at(-1).url, /\/178\?fields=id&access_token=tok$/);
  script.push({ status: 400, body: { error: { code: 200, error_subcode: 5258005, message: "API access blocked." } } });
  const dead = (await node("GET", "/account?connected=rosa")).text;
  assert.match(dead, /<i class=bad title='Graph 200\/5258005: API access blocked\.'>Not working: reconnect<\/i>/);
  assert.doesNotMatch(dead, /banner ok/);
  assert.match(dead, /<div class=banner><span><b>Connected, but Instagram refuses it<\/b>Graph 200\/5258005: API access blocked\.<\/span>/);
  // Meta down is not a dead token
  script.push({ status: 500, body: { error: { code: 1, message: "down" } } });
  const down = (await node("GET", "/account")).text;
  assert.match(down, /@rosa\.surf · <i class=no title='Graph 1\/null: down'>Couldn't check<\/i>/);
  script.push({ status: 429, body: { error: { code: 4, message: "too many calls" } } });   // a rate limit is not a dead token
  assert.match((await node("GET", "/account")).text, /<i class=no title='Graph 4\/null: too many calls'>Couldn't check<\/i>/);
  script.push({ body: { id: "178" } });
  assert.doesNotMatch((await node("GET", "/account?connected=nosuch")).text, /banner ok/);
  const none = await call("GET", "/account", { as: 2 }); // no client: the page on the stand-in shell
  assert.equal(none.status, 200);
  assert.match(none.text, /No clients yet/);
  assert.equal((await call("POST", "/account/disconnect", { as: 2, form: { client: "rosa" } })).status, 403); // not a member of rosa
  // a video going out right now keeps the token
  const flying = (await env.DB.prepare("SELECT slot_id FROM posts WHERE client = 'rosa' AND state = 'PUBLISHING'").all()).results.map((x) => x.slot_id);
  if (!flying.length) await env.DB.prepare("INSERT INTO posts (client, slot_id, state, created_at, updated_at) VALUES ('rosa', 'fly', 'PUBLISHING', '', '')").run();
  assert.equal((await call("POST", "/account/disconnect", { form: { client: "rosa" } })).status, 409);
  await env.DB.prepare("UPDATE posts SET state = 'QUEUED' WHERE client = 'rosa' AND state = 'PUBLISHING'").run();
  const r = await call("POST", "/account/disconnect", { form: { client: "rosa" } });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("Location"), "/account");
  const after = await env.DB.prepare("SELECT token_enc, page_id, ig_user_id, ig_username FROM clients WHERE id = 'rosa'").first();
  assert.deepEqual({ ...after }, { token_enc: null, page_id: null, ig_user_id: null, ig_username: null });
  const count = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM journal WHERE client = 'rosa' AND action = 'meta.disconnect'").first()).n;
  assert.equal(await count(), 1);
  assert.equal((await call("POST", "/account/disconnect", { form: { client: "rosa" } })).status, 303);
  assert.equal(await count(), 1); // nothing was connected: no second row
  const page = (await call("GET", "/account")).text;
  assert.match(page, />Connect Instagram<\/a>/);
  assert.doesNotMatch(page, />Reconnect<\/a>/);
  await env.DB.prepare("UPDATE clients SET token_enc = ?, page_id = ?, ig_user_id = ? WHERE id = 'rosa'").bind(before.token_enc, before.page_id, before.ig_user_id).run(); // as it was for anything after
  await env.DB.prepare("DELETE FROM posts WHERE client = 'rosa' AND slot_id = 'fly'").run();
  for (const s of flying) await env.DB.prepare("UPDATE posts SET state = 'PUBLISHING' WHERE client = 'rosa' AND slot_id = ?").bind(s).run();
});

test("Claude's limit pauses the week: no button until it resets, then Continue now, and the cron resumes it by itself", async () => {
  const wk = nextWeek(Date.now());
  const said = "You've hit your 5-hour limit · resets 1pm (Asia/Jerusalem)";
  const plan = (resume, extra = "") => env.DB.prepare("INSERT INTO jobs (kind, client, payload, state, result, created_at, updated_at) VALUES ('plan', 'rosa', ?, 'failed', ?, ?, ?)")
    .bind(JSON.stringify({ argv: ["spine.week", "prepare", "rosa", wk], instructions: "airy", engine: "html" }),
      JSON.stringify(`exit 3: 2026-w52-01: no unused Instagram song\n${extra}Claude limit reached: ${said}\nResume at: ${new Date(resume).toISOString()}\n`), Date.now(), Date.now())
    .run();
  const plans = async () => (await env.DB.prepare("SELECT payload, state FROM jobs WHERE kind = 'plan' ORDER BY id").all()).results;
  await env.DB.prepare("DELETE FROM jobs WHERE kind = 'plan'").run();   // other tests' plans
  // before the reset: why, and when it goes on; no button anywhere, not even on a failed video
  await plan(Date.now() + 3600_000);
  let page = (await call("GET", "/rosa")).text;
  assert.match(page, /<b>Paused: Claude&#39;s session limit is reached\.<\/b> Claude said: You&#39;ve hit your 5-hour limit · resets 1pm \(Asia\/Jerusalem\)\./);
  assert.match(page, /The week goes on by itself from where it stopped at <time /);
  assert.doesNotMatch(page, /value=continue|Last run failed|>Try again<\/button>/);
  await call("POST", "/rosa/week", { form: { action: "continue", week: wk } });
  assert.equal((await plans()).length, 1);   // refused: it would fail the same way
  await waiting("lp1", { state: "SCRIPTED" });
  await env.DB.prepare("INSERT INTO jobs (kind, client, slot_id, payload, state, result, created_at, updated_at) VALUES ('produce', 'rosa', 'lp1', ?, 'failed', '\"boom\"', 1, 1)")
    .bind(JSON.stringify({ argv: ["spine.manual", "produce", "rosa", "lp1"] })).run();
  const vid = (await call("GET", "/rosa/v/lp1")).text;
  assert.match(vid, /Paused: Claude&#39;s session limit is reached\.<\/b> Claude said: You&#39;ve hit your 5-hour limit[^<]*Re-run comes back at <time /);
  assert.doesNotMatch(vid, /value=retry/);
  await call("POST", "/rosa/v/lp1/decide", { form: { action: "retry" } });
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM jobs WHERE slot_id = 'lp1'").first()).n, 1);
  assert.deepEqual(await resumeWeeks(env.DB, Date.now()), []);   // the cron waits for the reset too
  // the reset has come: Re-run is back, the card offers Continue now, and the cron picks the week up itself
  await env.DB.prepare("DELETE FROM jobs WHERE kind = 'plan'").run();
  await plan(Date.now() - 60_000);
  page = (await call("GET", "/rosa")).text;
  assert.match(page, /<b>Claude&#39;s session limit has reset\.<\/b> The week goes on by itself within a few minutes\./);
  assert.match(page, /name=action value=continue><input type=hidden name=week value='\d{4}-W\d{2}'><button class='btn pri small'>Continue now<\/button>/);
  assert.match((await call("GET", "/rosa/v/lp1")).text, /value=retry/);
  assert.deepEqual(await resumeWeeks(env.DB, Date.now()), [`rosa ${wk}`]);
  assert.deepEqual(await resumeWeeks(env.DB, Date.now()), []);   // once: the new job is the week's newest
  const all = await plans();
  assert.equal(all.length, 2);
  assert.deepEqual(JSON.parse(all[1].payload), { argv: ["spine.week", "prepare", "rosa", wk] });   // the host keeps the batch's instructions and engine
  assert.match((await call("GET", "/rosa")).text, /Waiting for a PC with the files…/);
  // Continue now, before the cron: the same job
  await env.DB.prepare("DELETE FROM jobs WHERE kind = 'plan'").run();
  await plan(Date.now() - 60_000);
  await call("POST", "/rosa/week", { form: { action: "continue", week: wk } });
  assert.deepEqual(JSON.parse((await plans())[1].payload), { argv: ["spine.week", "prepare", "rosa", wk] });
  await env.DB.prepare("DELETE FROM jobs WHERE kind = 'plan' OR slot_id = 'lp1'").run();
});

test("a week that stopped for another reason says why, with Try again; failed videos get Re-run the failed", async () => {
  const wk = nextWeek(Date.now());
  await env.DB.prepare("INSERT INTO jobs (kind, client, payload, state, result, created_at, updated_at) VALUES ('plan', 'rosa', ?, 'failed', ?, ?, ?)")
    .bind(JSON.stringify({ argv: ["spine.week", "prepare", "rosa", wk] }), JSON.stringify("exit 1: x\nWeek stopped: Claude did not finish within 20 min\n"), Date.now(), Date.now()).run();
  const page = (await call("GET", "/rosa")).text;
  assert.match(page, /<b>The week stopped:<\/b> Claude did not finish within 20 min<\/div>/);
  assert.match(page, /value=continue>.*<button class='btn pri small'>Try again<\/button>/s);
  assert.doesNotMatch(page, /Paused/);
  // an edit that hit Claude's limit pauses the client too: Try again waits for the reset
  const limited = await env.DB.prepare("INSERT INTO jobs (kind, client, slot_id, payload, state, result, created_at, updated_at) VALUES ('revise', 'rosa', 'x9', '{}', 'failed', ?, ?, ?)")
    .bind(JSON.stringify(`exit 1: revise failed: Claude limit reached: You've hit your 5-hour limit · resets 1pm (Asia/Jerusalem)\nResume at: ${new Date(Date.now() + 3600_000).toISOString()}\n`), Date.now(), Date.now()).run();
  const held = (await call("GET", "/rosa")).text;
  assert.match(held, /<b>The week stopped:<\/b> Claude did not finish within 20 min<\/div><div class=note><b>Paused: Claude&#39;s session limit is reached\.<\/b>[^<]*<\/div><p class=hint>Try again comes back at <time /);
  assert.doesNotMatch(held, />Try again<\/button>/);
  await env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(limited.meta.last_row_id).run();
  // done, with failed videos: a Re-run for them on the card
  await env.DB.prepare("DELETE FROM jobs WHERE kind = 'plan'").run();
  const slot = `${wk.toLowerCase()}-01`;
  await waiting(slot, { state: "SCRIPTED" });
  await env.DB.prepare("INSERT INTO jobs (kind, client, payload, state, result, created_at, updated_at) VALUES ('plan', 'rosa', ?, 'done', ?, ?, ?)")
    .bind(JSON.stringify({ argv: ["spine.week", "prepare", "rosa", wk] }), JSON.stringify({ returncode: 0, failed: [{ slot, error: "boom" }] }), Date.now(), Date.now()).run();
  const done = (await call("GET", "/rosa")).text;
  assert.match(done, /1 failed; see the calendar/);
  assert.match(done, /<button class='btn pri small'>Re-run the 1 failed<\/button>/);
  await env.DB.prepare("DELETE FROM jobs WHERE kind = 'plan'").run();
  await env.DB.prepare("DELETE FROM posts WHERE slot_id = ?").bind(slot).run();
});
