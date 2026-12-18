// "Needs you" (src/pages/needs.ts): the member's open tasks at the top of the Overview, one card
// per task with the videos it holds, and each task's own page. Acceptance 1 of the Member Action
// Center: three videos with no spoken lines and no closing card are ONE section, 3 videos, 2 tasks;
// and 6 (part): resolving one video moves the counts at once.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { move, raise } from "../src/blockers.ts";
import { OPS, setState } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const SLOTS = ["2031-w05-01", "2031-w05-02", "2031-w05-03"];
const ctx = (client = "rosa") => ({ env, client, by: 1, now: Date.now() });

async function get(path, as = 1) {
  const res = await mf.dispatchFetch(`http://t${path}`, { headers: { Cookie: `s=${await mint({ sub: String(as), exp: NOW + 3600_000, ep: 0 }, SECRET)}` }, redirect: "manual" });
  return { status: res.status, text: await res.text() };
}

async function planned(client, slot, title, at) {
  await OPS.create_post(ctx(client), { slot_id: slot, fields: { scheduled_at: at } });
  await setState(ctx(client), slot, "BRIEFED", null, {});
  await OPS.set_files(ctx(client), { slot_id: slot, files: { "meta.json": JSON.stringify({ title }) } });
}

const CARD = { type: "missing_closing_card", scope: "account", title: "Define your closing card", explanation: "Your videos end on your own closing card." };
const lines = (videos) => ({
  type: "missing_spoken_lines", scope: "batch", scope_key: "2031-W05", title: "Write the lines you say", explanation: "You speak to camera in these videos.",
  videos: videos.map(([slot_id, hook, must]) => ({ slot_id, segment: { start_sec: 2, end_sec: 12 }, need: { title: slot_id, hook, must_say: must, words: [20, 28] } })),
});

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id IN ('rosa', 'acme')")   // a whole card: its own task is not what these tests are about
    .bind(JSON.stringify({ brand: "Rosa", cta: "Link in bio", destination: { kind: "link_in_bio" } })).run();
  await planned("rosa", SLOTS[0], "First", "2031-01-27T06:30:00+00:00");
  await planned("rosa", SLOTS[1], "Second", "2031-01-27T18:30:00+00:00");
  await planned("rosa", SLOTS[2], "Third", "2031-01-28T06:30:00+00:00");
  await planned("acme", "2031-w05-09", "Theirs", "2031-01-27T06:30:00+00:00");
});
after(() => mf.dispose());

const section = (html) => /<section class='card needs' id=needs>[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";

test("nothing to do: no section at all", async () => {
  const r = await get("/rosa");
  assert.equal(r.status, 200);
  assert.equal(section(r.text), "");
});

test("three videos with no lines and no card are one section: 3 videos, 2 tasks", async () => {
  const card = await raise(ctx(), { ...CARD, videos: SLOTS });
  const said = await raise(ctx(), lines([[SLOTS[0], "מה חדש?", ["שלום", "עולם"]], [SLOTS[1], "two", ["b"]], [SLOTS[2], "three", ["c"]]]));
  await raise(ctx(), { type: "system_fix", scope: "batch", scope_key: "2031-W05:ai-label", title: "Instagram AI label", assignee: "operator", videos: SLOTS });   // ours: not on the member's list
  const s = section((await get("/rosa")).text);
  assert.equal(s.match(/<section class='card needs'/g).length, 1);
  assert.match(s, /3 videos need you — 2 things to fix/);
  assert.equal(s.match(/<li class=ntask>/g).length, 2);
  assert.match(s, new RegExp(`href='/rosa/needs/${card.id}'>Define closing card</a>`));
  assert.match(s, new RegExp(`href='/rosa/needs/${said.id}'>Write the lines</a>`));
  for (const t of ["First", "Second", "Third"]) assert.match(s, new RegExp(`<b dir=auto>${t}</b>`));
  assert.match(s, /<time datetime="2031-01-27T06:30:00.000Z">/);   // each video's publish time
  assert.doesNotMatch(s, /Instagram AI label/);
  // the task's page: what each video asks for, right to left where the plan wrote it so
  const page = await get(`/rosa/needs/${said.id}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /<h1 dir=auto>Write the lines you say<\/h1>/);
  assert.match(page.text, /<span dir=auto>מה חדש\?<\/span>/);
  assert.match(page.text, /<mark>שלום<\/mark> <mark>עולם<\/mark>/);
  assert.match(page.text, /2–12 s/);
  assert.match(page.text, /20–28 words/);
});

test("one video's lines in: the counts move everywhere; the card done: it goes to Done", async () => {
  const live = (await OPS.blockers(ctx(), {})).filter((b) => b.assignee === "member");
  const said = live.find((b) => b.type === "missing_spoken_lines");
  const card = live.find((b) => b.type === "missing_closing_card");
  await env.DB.prepare("UPDATE blocker_videos SET value = '\"lines\"', resolved_at = ? WHERE blocker_id = ? AND slot_id = ?").bind(Date.now(), said.id, SLOTS[0]).run();
  let s = section((await get("/rosa")).text);
  assert.match(s, /3 videos need you — 2 things to fix/);   // the card still holds all three
  assert.match(s, /2 videos wait/);
  await move(ctx(), card.id, "resolved", "member");
  s = section((await get("/rosa")).text);
  assert.match(s, /2 videos need you — 1 thing to fix/);
  assert.equal(s.match(/<li class=ntask>/g).length, 1);
  assert.match(s, new RegExp(`<details class=nhist><summary>Done</summary><ul><li><a href='/rosa/needs/${card.id}' dir=auto>Define your closing card</a> <span class=muted>Done</span>`));
  assert.match((await get(`/rosa/needs/${card.id}`)).text, /Done: nothing more is needed here\./);
});

test("an account task with no video left still waits, and says every new video does", async () => {
  const r = await raise(ctx("acme"), { ...CARD, videos: [] });
  assert.equal(r.blocker.videos.length, 0);
  // acme has no member page for alice; root is an admin and reads it
  assert.match(section((await get("/acme", 3)).text), /1 thing to fix[\s\S]*Every new video waits for this/);
});

test("another client's task, or one of ours, is a 404; a non-member gets nothing", async () => {
  const theirs = (await OPS.blockers(ctx("acme"), {}))[0];
  assert.equal((await get(`/rosa/needs/${theirs.id}`)).status, 404);
  const ours = (await OPS.blockers(ctx(), {})).find((b) => b.assignee === "operator");
  assert.equal((await get(`/rosa/needs/${ours.id}`)).status, 404);
  assert.equal((await get("/rosa/needs/x1")).status, 404);
  assert.equal((await get(`/acme/needs/${theirs.id}`)).status, 403);   // alice is no member of acme
  assert.equal((await get(`/rosa/needs/${theirs.id}`, 2)).status, 403);   // bob is nobody's member
});
