// The blocker record (src/blockers.ts) against a local D1: one live task per root cause, the
// videos it blocks, its status moves and their audit trail, and that it is one client's only.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { blocker, detach, events, fingerprint, move, raise, settle } from "../src/blockers.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
before(async () => {
  ({ mf, env } = await start());
  const post = "INSERT INTO posts (client, slot_id, state, created_at, updated_at) VALUES (?, ?, 'BRIEFED', '', '')";
  await env.DB.batch([..."123"].map((n) => env.DB.prepare(post).bind("rosa", `w10-${n}`)).concat(env.DB.prepare(post).bind("acme", "w10-9")));
});
after(() => mf.dispose());

const ctx = (client = "rosa", by = 1, now = NOW) => ({ env, client, by, now });

async function op(name, args = {}, as = 1, client = "rosa") {
  const token = await mint({ sub: String(as), exp: NOW + 3600_000, ep: 0 }, SECRET);
  const res = await mf.dispatchFetch(`http://t/api/db/${client}/${name}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  return { status: res.status, ...(await res.json()) };
}

const CARD = { type: "missing_closing_card", scope: "account", title: "Define your closing card", explanation: "Your videos end on a card with your name and where to find you." };
const LINES = { type: "missing_spoken_lines", scope: "batch", scope_key: "2026-w10", title: "Write the lines", rules: { words: [20, 28] } };

test("three videos blocked by one missing closing card are one task", async () => {
  const first = await raise(ctx(), { ...CARD, videos: ["w10-1"] });
  assert.equal(first.created, true);
  assert.equal(first.blocker.fingerprint, "rosa:missing_closing_card:account");
  assert.equal(first.blocker.fingerprint, fingerprint("rosa", "missing_closing_card", "account"));
  assert.deepEqual([first.blocker.status, first.blocker.assignee, first.blocker.scope_key], ["open", "member", "account"]);
  const second = await raise(ctx(), { ...CARD, videos: ["w10-2", "w10-3"] });
  assert.deepEqual([second.id, second.created], [first.id, false]);
  assert.deepEqual(second.blocker.videos.map((v) => v.slot_id), ["w10-1", "w10-2", "w10-3"]);
  // found again on a video it already blocks: nothing new, in the task or in its trail
  const again = await raise(ctx(), { ...CARD, videos: ["w10-2"] });
  assert.deepEqual([again.id, again.created, again.blocker.videos.length], [first.id, false, 3]);
  assert.deepEqual((await events(ctx(), first.id)).map((e) => [e.what, e.old, e.new]), [
    ["created", null, "open"], ["video_added", null, "w10-1"], ["video_added", null, "w10-2"], ["video_added", null, "w10-3"],
  ]);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM blockers WHERE client = 'rosa'").first()).n, 1);
});

test("another cause is another task; a video carries its own segment and needs", async () => {
  const card = (await raise(ctx(), CARD)).id;
  const lines = await raise(ctx(), { ...LINES, videos: [
    { slot_id: "w10-1", segment: { start_sec: 2, end_sec: 12 }, need: { hook: "one", words: ["a", "b"] } },
    { slot_id: "w10-2", segment: { start_sec: 6, end_sec: 16 }, need: { hook: "two", words: ["c", "d"] } },
  ] });
  assert.notEqual(lines.id, card);
  assert.equal(lines.blocker.fingerprint, "rosa:missing_spoken_lines:2026-w10");
  assert.deepEqual(lines.blocker.rules, { words: [20, 28] });
  assert.deepEqual(lines.blocker.videos.map((v) => [v.slot_id, v.segment, v.need.words, v.resolved_at]), [
    ["w10-1", { start_sec: 2, end_sec: 12 }, ["a", "b"], null], ["w10-2", { start_sec: 6, end_sec: 16 }, ["c", "d"], null],
  ]);
  // the same batch of another week is its own task
  assert.notEqual((await raise(ctx(), { ...LINES, scope_key: "2026-w11", videos: ["w10-3"] })).id, lines.id);
  assert.equal((await raise(ctx(), { type: "system_fix", scope: "video", scope_key: "w10-3", title: "We are fixing this", videos: ["w10-3"] })).blocker.assignee, "system");
});

test("what a raise must say", async () => {
  for (const [given, code] of [
    [{ ...CARD, type: "missing_sleep" }, "type"],
    [{ ...CARD, scope: "galaxy" }, "scope"],
    [{ ...LINES, scope_key: "a week" }, "scope_key"],
    [{ ...LINES }, "videos"],   // below the account, a blocker names its videos
    [{ ...CARD, title: " " }, "title"],
    [{ ...CARD, assignee: "nobody" }, "assignee"],
    [{ ...CARD, fields: {} }, "fields"],
    [{ ...CARD, videos: ["w10-1", "w10-1"] }, "videos"],
    [{ ...LINES, videos: [{ slot_id: "w10-1", segment: { start_sec: 12, end_sec: 2 } }] }, "segment"],
  ]) await assert.rejects(raise(ctx(), given), (e) => e.status === 400 && e.message === code, code);
  await assert.rejects(raise(ctx(), { ...CARD, videos: ["w99-1"] }), (e) => e.status === 404 && e.message === "slot");
  await assert.rejects(raise(ctx(), { ...CARD, videos: ["w10-9"] }), (e) => e.status === 404);   // acme's video is no video of rosa's
});

test("every status change is in the trail: who, what, when, old, new", async () => {
  const id = (await raise(ctx(), { ...LINES, scope_key: "2026-w20", videos: ["w10-1"] })).id;
  await move(ctx("rosa", 1, NOW + 1), id, "submitted", "member", { revision: 1 });
  await move(ctx("rosa", null, NOW + 2), id, "validating", "system");
  await assert.rejects(move(ctx(), id, "submitted", "member"), (e) => e.status === 409 && e.message === "illegal");
  await assert.rejects(move(ctx(), id, "done", "member"), (e) => e.status === 400);
  await move(ctx("rosa", null, NOW + 3), id, "open", "system", { errors: ["too short"] });
  await move(ctx("rosa", 3, NOW + 4), id, "escalated", "operator");
  const done = await move(ctx("rosa", 3, NOW + 5), id, "resolved", "operator", { reason: "written for them" });
  assert.deepEqual([done.status, done.resolved_at], ["resolved", NOW + 5]);
  assert.deepEqual((await events(ctx(), id)).filter((e) => e.what === "status").map((e) => [e.at - NOW, e.by, e.actor, e.old, e.new, e.detail]), [
    [1, 1, "member", "open", "submitted", { revision: 1 }],
    [2, null, "system", "submitted", "validating", null],
    [3, null, "system", "validating", "open", { errors: ["too short"] }],
    [4, 3, "operator", "open", "escalated", null],
    [5, 3, "operator", "escalated", "resolved", { reason: "written for them" }],
  ]);
  for (const to of ["open", "submitted", "expired"]) await assert.rejects(move(ctx(), id, to, "operator"), (e) => e.status === 409, to);   // final
  // closed, the same cause found again is a new task
  const anew = await raise(ctx(), { ...LINES, scope_key: "2026-w20", videos: ["w10-1"] });
  assert.deepEqual([anew.created, anew.id !== id], [true, true]);
});

test("a cancelled video detaches; a task left with nothing to wait for closes, an account's stays", async () => {
  const lines = (await raise(ctx(), { ...LINES, scope_key: "2026-w30", videos: ["w10-1", "w10-2"] })).id;
  const card = (await raise(ctx(), { ...CARD, videos: ["w10-1", "w10-2", "w10-3"] })).id;
  const left = await detach(ctx(), "w10-1", "system", "cancelled");
  assert.ok(left.includes(lines) && left.includes(card));
  assert.deepEqual([(await blocker(ctx(), lines)).status, (await blocker(ctx(), lines)).videos.map((v) => v.slot_id)], ["open", ["w10-2"]]);
  await detach(ctx(), "w10-2");
  assert.deepEqual([(await blocker(ctx(), lines)).status, (await blocker(ctx(), lines)).videos.length], ["expired", 0]);
  assert.deepEqual((await events(ctx(), lines)).slice(-3).map((e) => [e.what, e.old, e.new, e.detail]), [
    ["video_detached", "w10-1", null, { why: "cancelled" }], ["video_detached", "w10-2", null, null], ["status", "open", "expired", { why: "no video left" }],
  ]);
  await detach(ctx(), "w10-3");
  const account = await blocker(ctx(), card);
  assert.deepEqual([account.status, account.videos.length], ["open", 0]);   // the account still has no closing card
  assert.deepEqual(await detach(ctx(), "w10-3"), []);
});

test("a task whose videos were all supplied resolves; one of them back is linked again", async () => {
  const made = await raise(ctx(), { ...LINES, scope_key: "2026-w40", videos: ["w10-1", "w10-2"] });
  const supply = (slot) => env.DB.prepare("UPDATE blocker_videos SET value = '\"said\"', resolved_at = ? WHERE blocker_id = ? AND slot_id = ?").bind(NOW, made.id, slot).run();
  await supply("w10-1");
  assert.equal((await settle(ctx(), made.id)).status, "open");   // the other still waits
  const back = await raise(ctx(), { ...LINES, scope_key: "2026-w40", videos: ["w10-1"] });   // its lines went missing again
  assert.deepEqual(back.blocker.videos.map((v) => [v.slot_id, v.value, v.resolved_at]), [["w10-1", null, null], ["w10-2", null, null]]);
  await supply("w10-1");
  await supply("w10-2");
  assert.equal((await settle(ctx(), made.id)).status, "resolved");
});

test("a blocker is its client's: another client's id is a 404, a non-member reaches nothing", async () => {
  const theirs = (await raise(ctx("acme", 3), { ...CARD, videos: ["w10-9"] })).id;
  assert.equal(theirs > 0, true);
  await assert.rejects(blocker(ctx(), theirs), (e) => e.status === 404 && e.message === "blocker");
  await assert.rejects(events(ctx(), theirs), (e) => e.status === 404);
  await assert.rejects(move(ctx(), theirs, "resolved", "member"), (e) => e.status === 404);
  assert.deepEqual(await detach(ctx(), "w10-9"), []);   // rosa detaching acme's slot touches nothing
  assert.equal((await blocker(ctx("acme", 3), theirs)).videos.length, 1);
  // over HTTP: alice is rosa's member, bob is nobody's, root is an admin
  assert.equal((await op("blocker", { id: theirs })).status, 404);
  assert.equal((await op("blocker", { id: theirs }, 3, "acme")).result.fingerprint, "acme:missing_closing_card:account");
  assert.equal((await op("blockers", {}, 2)).status, 403);
  assert.equal((await op("blocker_raise", CARD, 2)).status, 403);
  assert.equal((await op("blockers", {}, 1, "acme")).status, 403);
  const mine = (await op("blockers")).result;
  assert.ok(mine.length > 0 && mine.every((b) => b.client === "rosa" && b.status !== "resolved" && b.status !== "expired"));
  assert.ok((await op("blockers", { status: "all" })).result.length > mine.length);
  assert.ok((await op("blockers", { status: "expired" })).result.every((b) => b.status === "expired"));
  assert.equal((await op("blockers", { status: "sleeping" })).status, 400);
});

test("the ops a PC uses: raise, the blockers of a video, detach, the trail", async () => {
  const made = await op("blocker_raise", { ...LINES, scope_key: "2026-w50", videos: [{ slot_id: "w10-3", segment: { start_sec: 5, end_sec: 16 } }] });
  assert.deepEqual([made.status, made.result.created], [200, true]);
  assert.ok((await op("blockers", { slot_id: "w10-3" })).result.some((b) => b.id === made.result.id));
  assert.deepEqual((await op("blocker_events", { id: made.result.id })).result.map((e) => [e.what, e.actor, e.by]), [["created", "system", 1], ["video_added", "system", 1]]);
  assert.deepEqual((await op("blocker_detach", { slot_id: "w10-3", why: "the week was replanned" })).result.includes(made.result.id), true);
  assert.equal((await op("blocker", { id: made.result.id })).result.status, "expired");
  assert.deepEqual((await op("blockers", { slot_id: "w10-3" })).result.filter((b) => b.id === made.result.id), []);
});
