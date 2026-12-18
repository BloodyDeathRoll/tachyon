// A video's own page shows the tasks that hold it (src/pages/needs.ts videoNeeds), the same records
// as the Overview's "Needs you", and its status says "Waiting on you", never a failure, while the
// member's input is missing. Acceptance 2 and 6 of the Member Action Center.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { raise } from "../src/blockers.ts";
import { OPS, setState } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
let card;
let lines;
const SLOTS = ["2033-w09-01", "2033-w09-02", "2033-w09-03"];
const ctx = () => ({ env, client: "rosa", by: 1, now: Date.now() });
const words = (n) => Array.from({ length: n }, () => "מילה").join(" ");

async function call(method, path, form) {
  const headers = { Cookie: `s=${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}` };
  let body;
  if (form) {
    body = new URLSearchParams(form).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  const res = await mf.dispatchFetch(`http://t${path}`, { method, headers, body, redirect: "manual" });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

before(async () => {
  ({ mf, env } = await start());
  for (const [i, slot] of SLOTS.entries()) {
    await OPS.create_post(ctx(), { slot_id: slot, fields: { scheduled_at: `2033-03-0${i + 1}T06:30:00+00:00` } });
    await setState(ctx(), slot, "BRIEFED", null, {});
    await OPS.set_files(ctx(), { slot_id: slot, files: { "meta.json": JSON.stringify({ title: `Clip ${i + 1}` }), "caption.txt": "כיתוב\n" } });
  }
  // the PC tried to make the first and failed for want of the lines: still the member's to supply, not a failure
  await env.DB.prepare("INSERT INTO jobs (kind, client, slot_id, state, result, created_at, updated_at) VALUES ('produce', 'rosa', ?, 'failed', 'exit 1: Blocked', ?, ?)").bind(SLOTS[0], NOW, NOW).run();
  card = (await raise(ctx(), { type: "missing_closing_card", scope: "account", title: "Define your closing card", explanation: "Your videos end on your own card.", videos: SLOTS })).id;
  lines = (await raise(ctx(), {
    type: "missing_spoken_lines", scope: "batch", scope_key: "2033-W09", title: "Write the lines you say",
    videos: SLOTS.map((slot_id, i) => ({ slot_id, segment: { start_sec: 2 + i, end_sec: 12 + i }, need: { hook: `שורה ${i + 1}`, must_say: [["שלום"], ["תקרה"], ["שעה"]][i], words: [20, 28] } })),
  })).id;
});
after(() => mf.dispose());

test("each video's page shows both tasks; its lines are anchored to its own segment with the count and the words", async () => {
  for (const [i, slot] of SLOTS.entries()) {
    const r = await call("GET", `/rosa/v/${slot}`);
    assert.equal(r.status, 200);
    assert.match(r.text, /<h2>[\s\S]{0,400}Waiting on you<\/h2>/);
    assert.match(r.text, new RegExp(`href='/rosa/needs/${card}'>Define closing card</a>`));
    assert.match(r.text, new RegExp(`<form method=post action='/rosa/needs/${lines}' class=nform><input type=hidden name=key value='[\\w-]+'><input type=hidden name=only value='${slot}'>`));
    assert.match(r.text, new RegExp(`<span>${2 + i}–${12 + i} s</span>`));
    assert.match(r.text, new RegExp(`<span dir=auto>שורה ${i + 1}</span>`));
    assert.match(r.text, /<p class=nreq dir=rtl lang=he>20 עד 28 מילים/);
    assert.match(r.text, new RegExp(`<li data-w='${["שלום", "תקרה", "שעה"][i]}'>`));
    assert.match(r.text, /<span class='tag need wait'>Waiting on you<\/span>/);
  }
  const first = (await call("GET", `/rosa/v/${SLOTS[0]}`)).text;
  assert.doesNotMatch(first, /Blocked|Re-run|tag need fail/);   // its failed job is not shown as a failure
});

test("lines in from one video's page: back on that page; the other two still wait; the counts move", async () => {
  const r = await call("POST", `/rosa/needs/${lines}`, { only: SLOTS[0], back: "video", [`l:${SLOTS[0]}`]: `${words(20)} שלום` });
  assert.deepEqual([r.status, r.headers.get("Location")], [303, `/rosa/v/${SLOTS[0]}?got=1&making=0&waits=1&for=Define+your+closing+card`]);   // the card still holds it: told so
  const page = (await call("GET", `/rosa/v/${SLOTS[0]}`)).text;
  assert.doesNotMatch(page, /class=nform/);   // its lines are in
  assert.match(page, /Define closing card/);   // the card still holds it
  for (const slot of SLOTS.slice(1)) assert.match((await call("GET", `/rosa/v/${slot}`)).text, /class=nform/);
  const ov = (await call("GET", "/rosa")).text;
  assert.match(ov, /3 videos need you — 2 things to fix/);
  assert.match(ov, /2 videos wait/);
  assert.equal(ov.match(/<span class='tag need wait'>Waiting on you<\/span>/g).length, 3);
  assert.match(ov, /3 waiting on you|Waiting on you/);
  assert.match((await call("GET", "/rosa/calendar?w=2033-W09")).text, /Waiting on you/);
});

test("a fix of ours on a video: it says so and asks nothing; the video is not waiting on the member", async () => {
  await OPS.create_post(ctx(), { slot_id: "2033-w09-07", fields: {} });
  await setState(ctx(), "2033-w09-07", "BRIEFED", null, {});
  await raise(ctx(), { type: "system_fix", scope: "video", scope_key: "2033-w09-07:ai-label", title: "Instagram AI label", assignee: "operator", videos: ["2033-w09-07"] });
  const r = (await call("GET", "/rosa/v/2033-w09-07")).text;
  assert.match(r, /We are fixing something/);
  assert.match(r, /We are fixing this\. Nothing is needed from you\./);
  assert.doesNotMatch(r, /tag need wait|class=nform/);
  assert.match(r, /<span class='tag busy'>In production<\/span>/);
});
