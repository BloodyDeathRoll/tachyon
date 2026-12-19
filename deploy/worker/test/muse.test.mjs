// The daily brief of a client's Muse agent (src/muse.ts, the agent's own spec): the client's key
// from the Settings page, POST /v1/briefs once per brief_id with a video per opportunity on a Muse
// slot, then the status and the numbers of those videos. A brief is for the day it came, on the
// account's clock: 12:30, 16:30 and 18:30 of that day, never the next (operator, 2026-12-19). Each
// test runs with the account in a time zone where it is just past midnight now, so all of today's
// slots are ahead; one that needs free slots again gets its own minute past the half hour.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
let key;
let fresh = 0;

/** A zone whose clock reads `h`:xx now (Etc/GMT+N reads UTC minus N). */
const zoneAt = (h) => {
  const n = (((new Date().getUTCHours() - h) % 24) + 24) % 24;
  const N = n > 12 ? n - 24 : n;
  return `Etc/GMT${N >= 0 ? "+" : "-"}${Math.abs(N)}`;
};
/** The account with all of today's slots free and ahead: a zone just past midnight; after the first
    call, its own slots a minute later each time (12:31, 16:31, 18:31…), so none is taken already. */
async function freshDay(client = "rosa") {
  const z = zoneAt(0);
  const i = fresh++;
  const slots = i ? ["12", "16", "18"].map((h) => `${h}:${30 + i}`) : null;
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.timezone', ?, '$.muse_slots', json(?)) WHERE id = ?").bind(z, JSON.stringify(slots), client).run();
  return z;
}
const onClock = (at, zone) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at));
const dayOn = (ms, zone) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
let zone;

before(async () => {
  ({ mf, env } = await start());
  zone = await freshDay();
});
after(() => mf.dispose());

const cookie = async (id) => `s=${await mint({ sub: String(id), exp: NOW + 3600_000, ep: 0 }, SECRET)}`;
const count = async (sql, ...args) => (await env.DB.prepare(sql).bind(...args).first()).n;

async function call(method, path, body, headers = { Authorization: `Bearer ${key}` }) {
  const res = await mf.dispatchFetch(`http://t${path}`, { method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json(), headers: res.headers };
}
const send = (brief, headers) => call("POST", "/v1/briefs", brief, headers ?? { Authorization: `Bearer ${key}`, "Idempotency-Key": brief.brief_id });

async function makeKey(user = 1, client = "rosa") {
  const res = await mf.dispatchFetch(`http://t/${client}/muse-key`, { method: "POST", headers: { Cookie: await cookie(user) }, redirect: "manual" });
  const text = await res.text();
  return { status: res.status, text, key: />(tk_[0-9a-f]{64})</.exec(text)?.[1] };
}

const opp = (day, rank, more = {}) => ({
  opportunity_id: `opp_${day}_${rank}`, rank, title: `Idea ${rank}`, classification: "ride_the_moment", relevance_score: 8, confidence: "high", time_sensitive: false,
  why_it_works: "People saved the last one.", source_links: ["https://www.instagram.com/reel/other/"], hook: { on_screen: "6 ft at 14 s", voice: "Look at that period." },
  script_beats: ["Open on the cliff.", "Show the chart."], visual_direction: "Satellite, then the app.", caption: "Dawn at the reef.", cta: "Which spot next?",
  target_platforms: ["instagram", "facebook"], format: { aspect_ratio: "9:16", max_duration_sec: 45, language: "en", captions: true }, approval_mode: "auto_publish",
  tachyon_fields: { spot: "Uluwatu", live_forecast: "pull_from_rosa_at_generation" }, ...more,
});
const brief = (day, more = {}) => ({
  schema: "ros-surf.tachyon-brief/v1", brief_id: `brief_${day}`, date: day, headline: "Long period swell is the story.", guardrails: ["No competitor footage."],
  competitor_snapshot: [{ name: "Other", handle: "@other" }], opportunities: [opp(day, 1), opp(day, 2), opp(day, 3)], ...more,
});

test("no key, a wrong key, a session token: 401 on every route, and nothing is made", async () => {
  for (const h of [{}, { Authorization: "Bearer tk_nope" }, { Authorization: `Bearer ${(await cookie(1)).slice(2)}` }]) {
    assert.equal((await send(brief("2026-12-18"), h)).status, 401);
    assert.equal((await call("GET", "/v1/health", undefined, h)).status, 401);
    assert.equal((await call("GET", "/v1/briefs/brief_2026-12-18", undefined, h)).status, 401);
  }
  assert.equal(await count("SELECT count(*) AS n FROM posts"), 0);
});

test("Settings makes the key and shows it once with the address; the table holds its hash", async () => {
  const page = await (await mf.dispatchFetch("http://t/rosa/settings", { headers: { Cookie: await cookie(1) } })).text();
  assert.match(page, /<b>Muse<\/b>/);
  assert.match(page, /No key yet\./);
  assert.match(page, new RegExp(`for 12:30, 16:30, 18:30 \\(${zone.replace("+", "\\+")}\\) of the day the brief comes, never the next\\.`));
  const made = await makeKey();
  assert.equal(made.status, 200);
  assert.ok(made.key);
  assert.match(made.text, />http:\/\/t\/v1</);
  key = made.key;
  const row = await env.DB.prepare("SELECT * FROM muse_keys WHERE client = 'rosa'").first();
  assert.match(row.hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(row).includes(key));
  assert.equal(row.created_by, 1);
  const again = await (await mf.dispatchFetch("http://t/rosa/settings", { headers: { Cookie: await cookie(1) } })).text();
  assert.doesNotMatch(again, /tk_/);
  assert.match(again, /Key made /);
  assert.equal((await makeKey(2)).status, 403); // bob is no member of rosa
  assert.deepEqual((await call("GET", "/v1/health")).body, { ok: true, version: "1" });
  assert.ok((await env.DB.prepare("SELECT used_at FROM muse_keys WHERE client = 'rosa'").first()).used_at);
});

test("a brief: 202, three videos on Muse's slots, each a produce job; sent again it is the same brief", async () => {
  const b = brief("2026-12-18");
  const r = await send(b);
  assert.equal(r.status, 202);
  assert.equal(r.body.brief_id, "brief_2026-12-18");
  assert.equal(r.body.status, "accepted");
  assert.deepEqual(r.body.jobs.map((j) => [j.opportunity_id, j.rank, j.status]), [1, 2, 3].map((n) => [`opp_2026-12-18_${n}`, n, "queued"]));
  const ats = r.body.jobs.map((j) => j.publish_at);
  assert.equal(new Set(ats).size, 3);
  assert.deepEqual(ats.map((at) => onClock(at, zone)), ["12:30", "16:30", "18:30"]);   // the account's clock
  for (const at of ats) {
    assert.equal(dayOn(Date.parse(at), zone), dayOn(Date.now(), zone), at);   // the day the brief came
    assert.ok(Date.parse(at) >= Date.now() + 2 * 3600_000 - 60_000, at);
  }
  assert.deepEqual([...ats].sort(), ats); // rank 1 first
  const j = r.body.jobs[0];
  const row = await env.DB.prepare("SELECT * FROM posts WHERE slot_id = ?").bind(j.job_id).first();
  assert.equal(row.state, "BRIEFED");
  assert.equal(row.scheduled_at, j.publish_at);
  assert.equal(row.angle, "Idea 1");
  const job = await env.DB.prepare("SELECT * FROM jobs WHERE kind = 'produce' AND slot_id = ?").bind(j.job_id).first();
  const payload = JSON.parse(job.payload);
  assert.deepEqual(payload.argv, ["spine.manual", "produce", "rosa", j.job_id]);
  assert.equal(payload.engine, "html");
  assert.equal(job.by, null);
  assert.match(payload.prompt, /^An idea for one video, from DD/);
  assert.match(payload.prompt, /It is an idea, not an order/);
  assert.match(payload.prompt, /Title: Idea 1\n\nWhy it works: People saved the last one\.\n\nHook \(the first 3 seconds\):\non_screen: 6 ft at 14 s\nvoice: Look at that period\.\n\nBeats:\n1\. Open on the cliff\.\n2\. Show the chart\./);
  assert.match(payload.prompt, /CTA idea: Which spot next\?\n\nLength: at most 45 seconds\n\nFields:\nspot: Uluwatu\nlive_forecast: pull_from_rosa_at_generation\n\nBrief headline: Long period swell is the story\.\n\nGuardrails of the brief: 1\. No competitor footage\./);
  assert.doesNotMatch(payload.prompt, /instagram\.com|@other|auto_publish|facebook/); // evidence, the other accounts and what is the operator's call stay out
  // a Muse slot is none of the publishing slots: the calendar shows the video all the same
  const cal = await (await mf.dispatchFetch(`http://t/rosa/calendar?w=${j.job_id.slice(0, 8).toUpperCase()}`, { headers: { Cookie: await cookie(1) } })).text();
  assert.ok(cal.includes(`/rosa/v/${j.job_id}`));

  const again = await send(b);
  assert.equal(again.status, 202);
  assert.deepEqual(again.body, r.body); // as the first time, the publishing times included
  assert.equal(await count("SELECT count(*) AS n FROM posts"), 3);
  assert.equal(await count("SELECT count(*) AS n FROM jobs"), 3);
  const { schema, ...rest } = b; // the same brief from another serializer: its keys in another order, other whitespace
  const reordered = await mf.dispatchFetch("http://t/v1/briefs", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify({ ...rest, schema }, null, 3) });
  assert.equal(reordered.status, 202);
  const other = await send({ ...b, headline: "Changed." });
  assert.equal(other.status, 409);
  assert.equal(other.body.error, "idempotency");
});

test("the status follows the videos; the numbers come once one is live", async () => {
  const jobs = (await env.DB.prepare("SELECT slot_id FROM muse_jobs WHERE brief_id = 'brief_2026-12-18' ORDER BY rank").all()).results.map((x) => x.slot_id);
  let s = (await call("GET", "/v1/briefs/brief_2026-12-18")).body;
  assert.equal(s.status, "generating");
  assert.deepEqual(s.jobs.map((j) => [j.job_id, j.status, j.error]), jobs.map((id) => [id, "queued", null]));
  assert.equal(s.jobs[0].preview_url, `http://t/rosa/v/${jobs[0]}`);
  assert.deepEqual(s.jobs[0].published, []);
  await env.DB.prepare("UPDATE jobs SET state = 'running' WHERE slot_id = ?").bind(jobs[0]).run();
  await env.DB.prepare("UPDATE jobs SET state = 'failed', result = '\"render failed: no footage\"' WHERE slot_id = ?").bind(jobs[1]).run();
  await env.DB.prepare("UPDATE posts SET state = 'NEEDS_APPROVAL' WHERE slot_id = ?").bind(jobs[2]).run();
  s = (await call("GET", "/v1/briefs/brief_2026-12-18")).body;
  assert.equal(s.status, "partially_failed");
  assert.deepEqual(s.jobs.map((j) => j.status), ["generating", "failed", "ready_for_review"]);
  assert.match(s.jobs[1].error, /render failed: no footage/);
  await env.DB.prepare("UPDATE posts SET state = 'NEEDS_APPROVAL' WHERE slot_id IN (?, ?)").bind(jobs[0], jobs[1]).run();
  assert.equal((await call("GET", "/v1/briefs/brief_2026-12-18")).body.status, "ready_for_review");
  await env.DB.prepare("UPDATE posts SET state = 'QUEUED' WHERE slot_id IN (?, ?)").bind(jobs[0], jobs[1]).run();
  await env.DB.prepare("UPDATE posts SET state = 'MEASURING', ig_media_id = '99', permalink = 'https://www.instagram.com/reel/abc/', published_at = '2026-12-18T22:30:05+00:00' WHERE slot_id = ?").bind(jobs[2]).run();
  s = (await call("GET", "/v1/briefs/brief_2026-12-18")).body;
  assert.equal(s.status, "scheduled");
  assert.deepEqual(s.jobs.map((j) => j.status), ["scheduled", "scheduled", "published"]);
  assert.deepEqual(s.jobs[2].published, [{ platform: "instagram", url: "https://www.instagram.com/reel/abc/", published_at: "2026-12-18T22:30:05.000Z" }]);

  assert.deepEqual((await call("GET", "/v1/briefs/brief_2026-12-18/performance")).body.posts.map((p) => [p.job_id, p.views, p.measured_at]), [[jobs[2], null, null]]);
  const snap = "INSERT INTO metric_snapshots (client, post_id, source, window, collected_at, metrics) VALUES ('rosa', ?, 'ig_media', ?, ?, ?)";
  await env.DB.prepare(snap).bind(jobs[2], "24h", "2026-12-19T22:30:00+00:00", JSON.stringify({ views: 900, likes: 40, comments: 3, shares: 5, saved: 12 })).run();
  await env.DB.prepare(snap).bind(jobs[2], "h1", "2026-12-19T01:00:00+00:00", JSON.stringify({ views: 100 })).run();
  const perf = (await call("GET", "/v1/briefs/brief_2026-12-18/performance")).body;
  assert.deepEqual(perf, { brief_id: "brief_2026-12-18", posts: [{
    opportunity_id: "opp_2026-12-18_3", job_id: jobs[2], platform: "instagram", url: "https://www.instagram.com/reel/abc/", published_at: "2026-12-18T22:30:05.000Z",
    views: 900, likes: 40, comments: 3, shares: 5, saves: 12, follower_delta: null, measured_at: "2026-12-19T22:30:00.000Z",
  }] });
  await env.DB.prepare("DELETE FROM posts WHERE slot_id = ?").bind(jobs[0]).run();
  assert.deepEqual((await call("GET", "/v1/briefs/brief_2026-12-18")).body.jobs[0].error, "deleted");
  assert.equal((await call("GET", "/v1/briefs/brief_2000-01-01")).status, 404);
  assert.equal((await call("GET", "/v1/briefs/brief_2000-01-01/performance")).status, 404);
  assert.equal((await call("GET", "/v1/nothing")).status, 404);
});

test("a second brief the same day: 429 with Retry-After; one let in after it finds the day full and takes nothing of the next", async () => {
  const b = brief("2026-12-19");
  const r = await send(b);
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers.get("Retry-After")) > 0);
  assert.equal(await count("SELECT count(*) AS n FROM muse_briefs"), 1);
  await env.DB.prepare("UPDATE muse_briefs SET created_at = created_at - 86400000").run();
  const posts = await count("SELECT count(*) AS n FROM posts");
  const next = await send(b);
  assert.equal(next.status, 202);
  for (const j of next.body.jobs) {   // the slots the first one left free today, then nothing: never the next day
    if (j.status === "queued") assert.equal(dayOn(Date.parse(j.publish_at), zone), dayOn(Date.now(), zone), j.publish_at);
    else assert.deepEqual([j.status, j.job_id, j.error], ["skipped", null, "no slot left today"]);
  }
  assert.ok(next.body.jobs.some((j) => j.error === "no slot left today"));
  assert.equal(await count("SELECT count(*) AS n FROM posts"), posts + next.body.jobs.filter((j) => j.status === "queued").length);   // a video only for a slot today
});

test("expired and ignored opportunities are left out; one that expires before its slot too", async () => {
  await env.DB.prepare("UPDATE muse_briefs SET created_at = created_at - 86400000").run();
  await freshDay();
  const day = "2026-12-20";
  const soon = new Date(Date.now() + 60_000).toISOString();
  const r = await send(brief(day, { opportunities: [opp(day, 1, { time_sensitive: true, expires_at: "2020-01-01T00:00:00Z" }), opp(day, 2, { classification: "ignore" }), opp(day, 3, { time_sensitive: true, expires_at: soon })] }));
  assert.equal(r.status, 202);
  assert.deepEqual(r.body.jobs.map((j) => [j.status, j.job_id, j.error]), [["skipped", null, "expired"], ["skipped", null, "classified ignore"], ["skipped", null, "expires before the next free slot"]]);
  const s = (await call("GET", `/v1/briefs/brief_${day}`)).body;
  assert.equal(s.status, "failed");
  assert.deepEqual(s.jobs.map((j) => [j.status, j.error]), [["skipped", "expired"], ["skipped", "classified ignore"], ["skipped", "expires before the next free slot"]]);
  assert.deepEqual((await call("GET", `/v1/briefs/brief_${day}/performance`)).body.posts, []);
});

test("a brief off the schema is a 400 that names each field", async () => {
  const day = "2026-12-21";
  const fields = async (b, headers) => {
    const r = await send(b, headers);
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "schema");
    return r.body.errors.map((e) => e.field);
  };
  assert.deepEqual(await fields({}), ["schema", "brief_id", "opportunities"]);
  assert.deepEqual(await fields(brief(day, { schema: "v2" })), ["schema"]);
  assert.deepEqual(await fields(brief(day), { Authorization: `Bearer ${key}`, "Idempotency-Key": "other" }), ["Idempotency-Key"]);
  assert.deepEqual(await fields(brief(day, { opportunities: [opp(day, 1), opp(day, 2)] })), ["opportunities"]);
  assert.deepEqual(await fields(brief(day, { opportunities: [opp(day, 1), opp(day, 1), opp(day, 3)] })), ["opportunities", "opportunities"]);
  assert.deepEqual(
    await fields(brief(day, { opportunities: [opp(day, 1, { title: " ", rank: 7 }), opp(day, 2, { hook: "", script_beats: [] }), opp(day, 3, { opportunity_id: "a b", expires_at: "soon" })] })),
    ["opportunities[0].rank", "opportunities[0].title", "opportunities[1].script_beats", "opportunities[2].opportunity_id", "opportunities[2].expires_at"],
  );
  assert.deepEqual(await fields(brief(day, { opportunities: [opp(day, 1, { visual_direction: "x".repeat(13000) }), opp(day, 2), opp(day, 3)] })), ["opportunities[0]"]);
  assert.equal(await count("SELECT count(*) AS n FROM muse_briefs WHERE brief_id = ?", `brief_${day}`), 0);
});

test("the key says which client; its own slots; a client still in setup; a new key in place of the old", async () => {
  const acmeZone = zoneAt(0);
  await env.DB.prepare("UPDATE clients SET grants = ? WHERE id = 'acme'").bind(JSON.stringify({ muse_slots: ["03:15", "03:30", "03:45"], timezone: acmeZone })).run();
  const acme = { Authorization: `Bearer ${(await makeKey(3, "acme")).key}` };
  const r = await send(brief("2026-12-18"), acme); // rosa's brief_id is no conflict: another client
  assert.equal(r.status, 202);
  assert.deepEqual(r.body.jobs.map((j) => onClock(j.publish_at, acmeZone)), ["03:15", "03:30", "03:45"]);   // its own slots, on its own clock
  assert.equal(await count("SELECT count(*) AS n FROM posts WHERE client = 'acme'"), 3);
  assert.equal((await call("GET", "/v1/briefs/brief_2026-12-20", undefined, acme)).status, 404); // rosa's
  await env.DB.prepare("UPDATE clients SET status = 'setup' WHERE id = 'acme'").run();
  assert.equal((await send(brief("2026-12-25"), acme)).status, 409);
  const old = key;
  key = (await makeKey()).key;
  assert.notEqual(key, old);
  assert.equal((await call("GET", "/v1/health", undefined, { Authorization: `Bearer ${old}` })).status, 401);
  assert.equal((await call("GET", "/v1/health")).status, 200);
});

test("the agent's own sample brief (2026-12-18, as it sent it): 202, three jobs queued", async () => {
  await env.DB.prepare("UPDATE muse_briefs SET created_at = created_at - 86400000").run();
  await freshDay();
  const sample = JSON.parse(readFileSync(new URL("./muse-brief.sample.json", import.meta.url), "utf8"));
  sample.brief_id = "brief_sample"; // rosa's brief_2026-12-18 is taken above
  sample.opportunities[0].expires_at = "2099-12-21T23:59:59Z"; // the sample's own has passed by the time this runs
  const r = await send(sample);
  assert.equal(r.status, 202);
  assert.deepEqual(r.body.jobs.map((j) => [j.opportunity_id, j.rank, j.status]), [1, 2, 3].map((n) => [`opp_2026-12-18_${n}`, n, "queued"]));
  for (const j of r.body.jobs) assert.match(j.job_id, /^\d{4}-w\d\d-\d\d$/);
  const prompt = JSON.parse((await env.DB.prepare("SELECT payload FROM jobs WHERE slot_id = ?").bind(r.body.jobs[0].job_id).first()).payload).prompt;
  assert.match(prompt, /Title: Why Pipeline only works on a NW swell\n\nHook \(the first 3 seconds\): Pipeline is not always Pipeline\./);
  assert.match(prompt, /Beats:\n1\. North Pacific map, NW swell lines travelling toward Oahu\n2\. /);
  assert.match(prompt, /Fields:\nspot: Pipeline\n/);
  assert.equal((await call("GET", "/v1/briefs/brief_sample")).body.status, "generating");
});

test("the same brief sent twice at once: one video per opportunity, and both answers name the same jobs", async () => {
  await env.DB.prepare("UPDATE muse_briefs SET created_at = created_at - 86400000").run();
  await freshDay();
  const b = brief("2026-12-27");
  const [x, y] = await Promise.all([send(b), send(b)]);
  assert.equal(x.status, 202);
  assert.equal(y.status, 202);
  assert.deepEqual(x.body.jobs.map((j) => j.status), ["queued", "queued", "queued"]);
  assert.deepEqual(y.body, x.body);
  const rows = (await env.DB.prepare("SELECT m.slot_id, p.scheduled_at FROM muse_jobs m JOIN posts p ON p.client = m.client AND p.slot_id = m.slot_id WHERE m.brief_id = 'brief_2026-12-27' AND m.client = 'rosa'").all()).results;
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((r) => r.scheduled_at)).size, 3);
  assert.equal(await count("SELECT count(*) AS n FROM jobs WHERE client = 'rosa' AND slot_id IN (?, ?, ?)", ...rows.map((r) => r.slot_id)), 3);
  assert.equal(await count("SELECT count(*) AS n FROM muse_briefs WHERE brief_id = 'brief_2026-12-27'"), 1);
});

test("two different briefs sent at once: one is the day's, the other a 429; a deep field is still text", async () => {
  await env.DB.prepare("UPDATE muse_briefs SET created_at = created_at - 86400000").run();
  await freshDay();
  const deep = (day) => brief(day, { opportunities: [opp(day, 1, { tachyon_fields: { a: { b: { c: { d: { e: 1 } } } } } }), opp(day, 2), opp(day, 3)] });
  const [x, y] = await Promise.all([send(deep("2026-12-28")), send(deep("2026-12-29"))]);
  assert.deepEqual([x.status, y.status].sort(), [202, 429]);
  assert.equal(await count("SELECT count(*) AS n FROM muse_briefs WHERE client = 'rosa' AND brief_id IN ('brief_2026-12-28', 'brief_2026-12-29')"), 1);
  assert.equal(await count("SELECT count(*) AS n FROM muse_jobs WHERE client = 'rosa' AND brief_id IN ('brief_2026-12-28', 'brief_2026-12-29')"), 3);
  const won = x.status === 202 ? x : y;
  const prompt = JSON.parse((await env.DB.prepare("SELECT payload FROM jobs WHERE client = 'rosa' AND slot_id = ?").bind(won.body.jobs[0].job_id).first()).payload).prompt;
  assert.match(prompt, /\{"e":1\}/);
  assert.doesNotMatch(prompt, /\[object Object\]/);
});

test("nothing could be queued: a 503, and the day is not used up", async () => {
  await env.DB.prepare("UPDATE muse_briefs SET created_at = created_at - 86400000").run();
  await freshDay();
  const posts = await count("SELECT count(*) AS n FROM posts");
  await env.DB.prepare("CREATE TRIGGER muse_down BEFORE INSERT ON muse_jobs BEGIN SELECT RAISE(ABORT, 'down'); END").run();
  const r = await send(brief("2027-01-02"));
  await env.DB.prepare("DROP TRIGGER muse_down").run();
  assert.equal(r.status, 503);
  assert.equal(r.body.error, "unavailable");
  assert.equal(await count("SELECT count(*) AS n FROM muse_briefs WHERE brief_id = 'brief_2027-01-02'"), 0);
  assert.equal(await count("SELECT count(*) AS n FROM posts"), posts);
  const next = await send(brief("2027-01-03")); // a corrected brief under a new id, the same day
  assert.equal(next.status, 202);
  assert.deepEqual(next.body.jobs.map((j) => j.status), ["queued", "queued", "queued"]);
});

test("a brief late in the day: the slots gone or too near are not moved to tomorrow; it is skipped", async () => {
  await env.DB.prepare("UPDATE muse_briefs SET created_at = created_at - 86400000").run();
  const late = zoneAt(17);   // 17:xx there: 12:30 and 16:30 are past, 18:30 is under two hours away
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.timezone', ?, '$.muse_slots', json('null')) WHERE id = 'rosa'").bind(late).run();
  const posts = await count("SELECT count(*) AS n FROM posts");
  const r = await send(brief("2027-01-09"));
  assert.equal(r.status, 202);
  assert.deepEqual(r.body.jobs.map((j) => [j.status, j.error]), [1, 2, 3].map(() => ["skipped", "no slot left today"]));
  assert.equal(await count("SELECT count(*) AS n FROM posts"), posts);
});
