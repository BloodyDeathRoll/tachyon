// Measuring and pickup (src/insights.ts, src/pickup.ts) in Node against the harness D1 and
// R2, Meta's answers scripted: what is due when, the per-minute cap, the account rows,
// linking a reel posted by hand, importing one, and the cron minute that runs them.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Budget, countedDB, countedFetch, countedR2 } from "../src/budget.ts";
import { PICKUP_COST, tick } from "../src/cron.ts";
import { seal } from "../src/crypto.ts";
import { iso, OPS, setState } from "../src/db.ts";
import { derived, due, hourKey, PER_MINUTE, step } from "../src/insights.ts";
import { IMPORT_COST, LINK_COST, newSlotId, pickup, title, when } from "../src/pickup.ts";
import { start } from "./harness.mjs";

const T0 = Date.parse("2030-03-10T10:17:00Z"); // minute 17: the pickup minute
const TSECRET = "token-secret";
let mf;
let env;
const script = [];
const calls = [];
const fetcher = async (url, init = {}) => {
  calls.push({ method: init.method ?? "GET", url });
  const next = script.shift();
  if (!next) throw new Error(`unexpected fetch ${url}`);
  if (next.bytes) return new Response(next.bytes, { status: 200 });
  return new Response(JSON.stringify(next.body ?? {}), { status: next.status ?? 200 });
};
const insight = (name, value) => ({ name, values: [{ value }] });
const mediaAnswers = (views, reach) => [
  { body: { data: [insight("views", views), insight("reach", reach), insight("likes", 2), insight("shares", 1)] } },
  { status: 400, body: { error: { code: 100, message: "not supported" } } },
  { status: 400, body: { error: { code: 100, message: "not supported" } } },
  { status: 400, body: { error: { code: 100, message: "not supported" } } },
];
const hourlyAnswer = (views, reach) => ({ body: { data: [insight("views", views), insight("reach", reach)] } }); // an hourly row: one call, no optional metrics

before(async () => {
  ({ mf, env } = await start());
  env = { ...env, MEDIA_PUBLIC_URL: "https://pub.example", TOKEN_SECRET: TSECRET };
  await env.DB.prepare("UPDATE clients SET token_enc = ?, ig_user_id = '178', publisher = 'worker' WHERE id = 'rosa'").bind(await seal("tok", TSECRET)).run();
});
after(() => mf.dispose());

const ctx = (now = T0) => ({ env, client: "rosa", by: 1, now });
const rosa = () => env.DB.prepare("SELECT * FROM clients WHERE id = 'rosa'").first();
const post = (slot) => env.DB.prepare("SELECT * FROM posts WHERE slot_id = ?").bind(slot).first();
const snaps = (slot) => env.DB.prepare("SELECT window, metrics FROM metric_snapshots WHERE post_id IS ? ORDER BY id").bind(slot).all().then((r) => r.results);

/** A reel live since `publishedAt`, in MEASURING. */
async function live(slot, mediaId, publishedAt, caption = `Caption ${slot}`) {
  await OPS.create_post(ctx(), { slot_id: slot, fields: {} });
  for (const s of ["BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL", "APPROVED", "QUEUED", "PUBLISHING"]) await setState(ctx(), slot, s, null, {});
  await setState(ctx(), slot, "PUBLISHED", null, { ig_media_id: mediaId, permalink: `https://instagram.com/reel/${mediaId}`, published_at: publishedAt });
  await setState(ctx(), slot, "MEASURING", null, {});
  await OPS.set_files(ctx(), { slot_id: slot, files: { "caption.txt": caption + "\n", "meta.json": JSON.stringify({ duration_s: 20 }) } });
}

test("derived ratios and the hour key", () => {
  const d = derived({ reach: 100, shares: 5, likes: 10, saved: 2, comments: 1, follows: null, ig_reels_avg_watch_time: 5000 }, 20);
  assert.deepEqual(d, { sends_per_reach: 0.05, likes_per_reach: 0.1, saves_per_reach: 0.02, follows_per_reach: 0, comments_per_reach: 0.01, hold: 0.25 });
  assert.equal(derived({ reach: 0 }, null).sends_per_reach, null);
  assert.equal(hourKey(T0), "h:2030-03-10T10");
  assert.equal(when("2030-03-10T09:00:00+0000"), "2030-03-10T09:00:00+00:00");
  assert.equal(title("Short one. More here"), "Short one");
  assert.equal(title("x".repeat(70) + " and then some words here"), "x".repeat(64));
});

test("what is due: the windows after publish, one hourly row per hour, the account rows", async () => {
  const day = 24 * 3600_000;
  await live("a", "m-a", iso(T0 - 25 * 3600_000)); // 24h due, 72h not
  await live("b", "m-b", iso(T0 - 8 * day)); // all three due
  await live("c", "m-c", iso(T0 - 40 * day)); // all due, too old for hourly
  const work = await due(ctx(), T0);
  assert.deepEqual(
    work.map((w) => (w.kind === "media" ? `${w.slot}:${w.window}` : w.kind === "hourly" ? `${w.slot}:h` : w.kind)),
    ["a:24h", "b:24h", "b:72h", "b:7d", "c:24h", "c:72h", "c:7d", "a:h", "b:h", "account", "account7d"],
  );
});

test("a minute does at most PER_MINUTE media snapshots, then the account rows; the 7d snapshot analyzes", async () => {
  for (let i = 0; i < PER_MINUTE; i++) script.push(...mediaAnswers(10 + i, 100));
  script.push(
    { body: { data: [insight("views", 500), insight("reach", 400)] } },
    { body: { followers_count: 1200, media_count: 30 } },
    { body: { data: [insight("views", 100), insight("reach", 90)] } },
    { body: { followers_count: 1200 } },
  );
  const log = await step(env, await rosa(), "tok", T0, fetcher);
  assert.equal(log.length, PER_MINUTE + 2);
  assert.deepEqual(log.slice(-2), ["account", "account7d"]);
  assert.equal(script.length, 0);
  assert.equal((await post("b")).state, "ANALYZED"); // its 7d snapshot landed in the first minute: windows go first
  let a = await snaps("a");
  assert.deepEqual(a.map((s) => s.window), ["24h"]);
  const m = JSON.parse(a[0].metrics);
  assert.equal(m.views, 10);
  assert.equal(m.reels_skip_rate, null);
  assert.equal(m._derived.hold, undefined); // no avg watch time in the answers
  const daily = await env.DB.prepare("SELECT metrics FROM metric_snapshots WHERE window = 'daily'").first();
  assert.equal(JSON.parse(daily.metrics).date, "2030-03-10");
  assert.equal(JSON.parse(daily.metrics).followers_count, 1200);
  const rolling = await env.DB.prepare("SELECT metrics FROM metric_snapshots WHERE window = '7d' AND post_id IS NULL").first();
  assert.equal(JSON.parse(rolling.metrics).as_of, iso(T0));
  // the next minute carries on with what is left (9 media items were due), and the account rows are done for the hour
  const left = await due(ctx(), T0 + 60_000);
  assert.equal(left.filter((w) => w.kind === "media" || w.kind === "hourly").length, 9 - PER_MINUTE);
  assert.equal(left.filter((w) => w.kind === "account" || w.kind === "account7d").length, 0);
  script.push(...mediaAnswers(1, 1), hourlyAnswer(1, 1), hourlyAnswer(1, 1)); // c's 7d window, then a's and b's hourly rows
  await step(env, await rosa(), "tok", T0 + 60_000, fetcher);
  assert.equal(script.length, 0);
  assert.equal((await post("a")).state, "MEASURING");
  a = await snaps("a");
  assert.deepEqual(a.map((s) => s.window), ["24h", "h:2030-03-10T10"]);
  assert.deepEqual(await due(ctx(), T0 + 120_000), []);
  // a minute with little budget stops before the first snapshot and says so
  await env.DB.prepare("DELETE FROM metric_snapshots WHERE window = 'h:2030-03-10T10'").run();
  assert.deepEqual(await step(env, await rosa(), "tok", T0 + 120_000, fetcher, new Budget(2)), ["budget"]);
  script.push(hourlyAnswer(1, 1), hourlyAnswer(1, 1));
  await step(env, await rosa(), "tok", T0 + 120_000, fetcher);
});

test("a missing permalink is filled in from the media, for a month after publish or with no date at all", async () => {
  await env.DB.prepare("UPDATE posts SET permalink = NULL WHERE slot_id = 'a'").run();
  script.push({ body: { id: "m-a", permalink: "https://instagram.com/reel/m-a2" } });
  const log = await step(env, await rosa(), "tok", T0 + 120_000, fetcher);
  assert.deepEqual(log, ["permalinks: a"]);
  assert.equal((await post("a")).permalink, "https://instagram.com/reel/m-a2");
  await env.DB.prepare("UPDATE posts SET permalink = NULL WHERE slot_id IN ('c', 'b')").run(); // c: 40 days old, left alone
  await env.DB.prepare("UPDATE posts SET published_at = NULL WHERE slot_id = 'b'").run(); // no date: still asked
  script.push({ body: { id: "m-b", permalink: "https://instagram.com/reel/m-b" } });
  assert.deepEqual(await step(env, await rosa(), "tok", T0 + 120_000, fetcher), ["permalinks: b"]);
  assert.equal(script.length, 0);
  await env.DB.prepare("UPDATE posts SET published_at = ? WHERE slot_id = 'b'").bind(iso(T0 - 8 * 24 * 3600_000)).run();
});

test("pickup links a slot waiting with the same caption and imports a new reel with its cover", async () => {
  await OPS.create_post(ctx(), { slot_id: "w", fields: {} });
  for (const s of ["BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL"]) await setState(ctx(), "w", s, null, {});
  await OPS.set_files(ctx(), { slot_id: "w", files: { "caption.txt": "Posted By Hand  today\n" } });
  assert.equal(await newSlotId(ctx(), "2030-03-10T09:00:00+00:00"), "2030-w10-01"); // a Sunday, the last day of ISO week 10
  script.push(
    { body: { data: [
      { id: "m-new", caption: "A fresh one. Second sentence.", timestamp: "2030-03-10T09:30:00+0000", permalink: "https://instagram.com/reel/m-new", media_product_type: "REELS", thumbnail_url: "https://cdn/thumb.jpg" },
      { id: "m-hand", caption: "posted by hand today", timestamp: "2030-03-10T09:00:00+0000", permalink: "https://instagram.com/reel/m-hand", media_product_type: "REELS" },
      { id: "m-a", caption: "Caption a", timestamp: "2030-03-09T09:00:00+0000", permalink: "x", media_product_type: "REELS" }, // linked already
      { id: "m-old", caption: "old", timestamp: "2029-01-01T09:00:00+0000", permalink: "x", media_product_type: "REELS" }, // before the oldest linked one
      { id: "m-img", caption: "a photo", timestamp: "2030-03-10T09:40:00+0000", permalink: "x", media_product_type: "FEED" },
    ] } },
    { bytes: new Uint8Array([255, 216, 255]) },
  );
  // counted as the cron counts it: one link and one import must fit the costs the cron plans with
  const b = new Budget();
  const out = await pickup({ ...env, DB: countedDB(env.DB, b), MEDIA: countedR2(env.MEDIA, b) }, await rosa(), "tok", T0, countedFetch(fetcher, b), b);
  assert.ok(b.used <= PICKUP_COST + LINK_COST + IMPORT_COST, `a link and an import cost ${b.used}`);
  assert.deepEqual(out, [
    { media: "m-hand", slot_id: "w", linked: true },
    { media: "m-new", slot_id: "2030-w10-01", linked: false },
  ]);
  const w = await post("w");
  assert.equal(w.state, "MEASURING");
  assert.equal(w.ig_media_id, "m-hand");
  assert.equal(w.published_at, "2030-03-10T09:00:00+00:00");
  const n = await post("2030-w10-01");
  assert.equal(n.state, "MEASURING");
  assert.equal(n.engine, "instagram");
  assert.equal(n.angle, "A fresh one");
  assert.match(n.cover_key, /^rosa\/2030-w10-01\/[0-9a-f]{32}\.jpg$/);
  assert.equal((await env.MEDIA.head(n.cover_key)).size, 3);
  const f = await OPS.files(ctx(), { slot_id: "2030-w10-01" });
  assert.equal(f["caption.txt"], "A fresh one. Second sentence.\n");
  assert.equal(JSON.parse(f["meta.json"]).plan, "pickup");
  const j = await env.DB.prepare("SELECT action, json_extract(intent, '$.to') AS t FROM journal WHERE target = 'w' AND id > (SELECT max(id) FROM journal WHERE target = 'w' AND json_extract(intent, '$.to') = 'NEEDS_APPROVAL') ORDER BY id").all().then((r) => r.results);
  assert.deepEqual(j.map((x) => [x.action, x.t]), [["meta.link_by_hand", null], ["post.state", "MANUAL_HANDOFF"], ["post.state", "PUBLISHED"], ["post.state", "MEASURING"]]);
  const walk = await env.DB.prepare("SELECT json_extract(intent, '$.to') AS t FROM journal WHERE target = '2030-w10-01' AND action = 'post.state' ORDER BY id").all().then((r) => r.results.map((x) => x.t));
  assert.deepEqual(walk, ["BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL", "MANUAL_HANDOFF", "PUBLISHED", "MEASURING"]);
  assert.equal(n.version, 1);
  // the same list again: nothing new
  script.push({ body: { data: [{ id: "m-new", caption: "A fresh one.", timestamp: "2030-03-10T09:30:00+0000", media_product_type: "REELS" }] } });
  assert.deepEqual(await pickup(env, await rosa(), "tok", T0 + 1000, fetcher), []);
  // an import whose row moved on under it (the UPDATE matched nothing) is cleaned up and reported
  const racy = {
    ...env,
    DB: new Proxy(env.DB, {
      get(t, k) {
        if (k !== "batch") return typeof t[k] === "function" ? t[k].bind(t) : t[k];
        return async (stmts) => {
          if (stmts.length > 2) await env.DB.prepare("UPDATE posts SET state = 'BRIEFED' WHERE slot_id = '2030-w10-02'").run();
          return t.batch(stmts);
        };
      },
    }),
  };
  const raceList = { body: { data: [{ id: "m-race", caption: "Raced", timestamp: "2030-03-10T10:00:00+0000", media_product_type: "REELS" }] } };
  // what pickup costs around the import: the same list, the import skipped for budget
  const counted = (e, b) => ({ ...e, DB: countedDB(e.DB, b), MEDIA: countedR2(env.MEDIA, b) });
  const around = new Budget(IMPORT_COST - 1);
  script.push(raceList);
  assert.deepEqual(await pickup(counted(env, around), await rosa(), "tok", T0 + 1000, countedFetch(fetcher, around), around), [{ media: "m-race", skipped: "budget" }]);
  script.push(raceList);
  // counted as the cron counts it: a failed import, cleanup included, fits IMPORT_COST alone
  const spent = new Budget();
  const raced = await pickup(counted(racy, spent), await rosa(), "tok", T0 + 1000, countedFetch(fetcher, spent), spent);
  assert.equal(raced.length, 1);
  assert.match(raced[0].error, /moved on under the import/);
  assert.ok(spent.used - around.used <= IMPORT_COST, `a failed import (theirs kept) cost ${spent.used - around.used}`);
  // the other writer moved the row on: it and its history stay, only the import's own files go
  assert.equal((await post("2030-w10-02")).state, "BRIEFED");
  assert.ok((await env.DB.prepare("SELECT count(*) AS n FROM journal WHERE target = '2030-w10-02'").first()).n > 0);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM post_files WHERE slot_id = '2030-w10-02'").first()).n, 0);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM posts WHERE slot_id = '2030-w10-02'"),
    env.DB.prepare("DELETE FROM journal WHERE target = '2030-w10-02'"),
  ]);
  // an import that fails before its row moves (the batch itself refused): everything it made goes
  let refused = false;
  const broken = {
    ...env,
    DB: new Proxy(env.DB, {
      get(t, k) {
        if (k !== "batch") return typeof t[k] === "function" ? t[k].bind(t) : t[k];
        return async (stmts) => {
          if (stmts.length > 2 && !refused) {
            refused = true; // the import's batch only; the cleanup after it goes through
            throw new Error("D1 down");
          }
          return t.batch(stmts);
        };
      },
    }),
  };
  script.push(raceList);
  const spent2 = new Budget();
  const failed = await pickup(counted(broken, spent2), await rosa(), "tok", T0 + 1000, countedFetch(fetcher, spent2), spent2);
  assert.match(failed[0].error, /D1 down/);
  assert.ok(spent2.used - around.used <= IMPORT_COST, `a failed import (all removed) cost ${spent2.used - around.used}`);
  assert.equal(await post("2030-w10-02"), null);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM journal WHERE target = '2030-w10-02'").first()).n, 0);
  // a new reel with no budget left for an import waits for the next hour
  script.push({ body: { data: [{ id: "m-late", caption: "Late", timestamp: "2030-03-10T10:00:00+0000", media_product_type: "REELS" }] } });
  assert.deepEqual(await pickup(env, await rosa(), "tok", T0 + 1000, fetcher, new Budget(IMPORT_COST - 1)), [{ media: "m-late", skipped: "budget" }]);
  assert.equal(await post("2030-w10-02"), null);
});

test("the cron minute runs pickup at :17 and insights every 5th minute, after the publish step", async () => {
  script.push({ body: { data: [] } });
  let out = await tick(env, T0, fetcher);
  assert.deepEqual(out.rosa, []); // nothing due to publish, nothing new to pick up
  assert.match(calls.at(-1).url, /\/178\/media\?/);
  const n = calls.length;
  out = await tick(env, T0 + 60_000, fetcher); // :18: no measuring minute (INSIGHTS_EVERY), so no Graph call
  assert.deepEqual(out.rosa, []);
  assert.equal(calls.length, n);
  script.push(hourlyAnswer(1, 1), hourlyAnswer(1, 1)); // :20, insights: the two reels pickup made want this hour's row
  out = await tick(env, T0 + 3 * 60_000, fetcher);
  assert.deepEqual(out.rosa, ["insights w hourly", "insights 2030-w10-01 hourly"]);
  out = await tick(env, T0 + 3 * 60_000, fetcher);
  assert.deepEqual(out.rosa, []); // nothing more due this hour
  await env.DB.prepare("DELETE FROM metric_snapshots WHERE window = 'daily'").run();
  script.push({ body: { data: [] } }, { body: { followers_count: 1 } });
  out = await tick(env, T0 + 3 * 60_000, fetcher);
  assert.deepEqual(out.rosa, ["insights account"]);
});

test("the time of day and the week follow the client's zone (grants timezone), UTC without one", async () => {
  const { wall } = await import("../src/pages/insights.ts");
  const at = Date.UTC(2026, 10, 11, 6, 30); // 06:30 UTC on Wed 11 Nov
  assert.equal(new Date(wall(at, "Asia/Jerusalem")).getUTCHours(), 8); // IST, +2 in November
  assert.equal(new Date(wall(Date.UTC(2026, 6, 1, 6, 30), "Asia/Jerusalem")).getUTCHours(), 9); // IDT, +3 in July
  assert.equal(wall(at, "UTC"), at);
  assert.equal(wall(at, "Not/AZone"), at);
  const late = Date.UTC(2026, 10, 15, 22, 30); // Sunday 22:30 UTC is Monday 00:30 in Israel: the next week
  assert.equal(new Date(wall(late, "Asia/Jerusalem")).getUTCDay(), 1);
});

test("the newest video is measured first, whatever its place in the schedule", async () => {
  await live("p1", "m-p1", iso(T0 - 20 * 24 * 3600_000)); // first in slot order, published long ago
  await live("p2", "m-p2", iso(T0 - 2 * 3600_000)); // last in slot order, published 2 hours ago
  const hours = (await due(ctx(), T0)).filter((w) => w.kind === "hourly" && ["p1", "p2"].includes(w.slot)).map((w) => w.slot);
  assert.deepEqual(hours, ["p2", "p1"]);
});

test("a minute too tight for a video still takes the account rows: the overview tiles never go stale behind the videos", async () => {
  const later = T0 + 3600_000; // the next hour: every live video's hourly row and the rolling 7-day row are due
  const work = await due(ctx(later), later);
  assert.ok(work.some((w) => w.kind === "hourly"));
  assert.deepEqual(work.filter((w) => w.kind === "account" || w.kind === "account7d").map((w) => w.kind), ["account7d"]);
  script.push({ body: { data: [insight("views", 700)] } }, { body: { followers_count: 40 } });
  assert.deepEqual(await step(env, await rosa(), "tok", later, fetcher, new Budget(6)), ["budget", "account7d"]); // an hourly row (3) would leave too little for the account row (4)
  assert.equal(script.length, 0);
  const rolling = await env.DB.prepare("SELECT metrics FROM metric_snapshots WHERE window = '7d' AND post_id IS NULL").first();
  assert.equal(JSON.parse(rolling.metrics).as_of, iso(later));
});

test("a video under 48 hours old is read again every measuring run, its rise counted once; an older one waits for the next hour", async () => {
  const at = T0 + 2 * 3600_000; // 12:17: a fresh hour, nothing read yet
  await env.DB.prepare("DELETE FROM metric_snapshots WHERE source = 'ig_media' AND window LIKE 'h:%'").run();
  await env.DB.prepare("UPDATE posts SET state = 'REMOVED' WHERE slot_id NOT IN ('p1', 'p2')").run(); // p2: 4 hours old, p1: 20 days
  for (const w of ["24h", "72h", "7d"]) await env.DB.prepare("INSERT INTO metric_snapshots (client, post_id, source, window, collected_at, metrics) VALUES ('rosa', 'p1', 'ig_media', ?, ?, '{}')").bind(w, iso(T0)).run(); // p1's windows done
  const hourly = async (now) => (await due(ctx(now), now)).filter((w) => w.kind === "hourly").map((w) => w.slot);
  assert.deepEqual(await hourly(at), ["p2", "p1"]);
  script.push(hourlyAnswer(100, 80), hourlyAnswer(50, 40), { body: { data: [insight("views", 900)] } }, { body: { followers_count: 41 } }); // then this hour's rolling account row
  await step(env, await rosa(), "tok", at, fetcher);
  assert.deepEqual(await hourly(at + 60_000), []); // read a minute ago: not again yet
  assert.deepEqual(await hourly(at + 5 * 60_000), ["p2"]); // the next measuring run: only the young one
  script.push(hourlyAnswer(130, 95));
  await step(env, await rosa(), "tok", at + 5 * 60_000, fetcher);
  assert.equal(script.length, 0);
  const rows = (await snaps("p2")).filter((s) => s.window.startsWith("h:"));
  assert.deepEqual(rows.map((s) => JSON.parse(s.metrics).views), [130]); // the hour's row replaced, not doubled
  const gain = await env.DB.prepare("SELECT gain FROM view_gains WHERE client = 'rosa' AND hour = ?").bind(iso(at).slice(0, 13)).first();
  assert.equal(gain.gain, 100 + 30 + 50); // p2: 100, then the 30 more; p1: 50; each counted once
});
