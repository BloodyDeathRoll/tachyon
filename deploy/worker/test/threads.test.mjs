// A task's and a video's conversation (src/threads.ts, src/pages/thread.ts): the member and the
// operator write there, Tachyon adds its own lines, a file is checked by its bytes, and nobody
// reads or writes another client's thread. Acceptance 10 (messages half) of the spec.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { raise } from "../src/blockers.ts";
import { OPS, setState } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
let task;
let theirs;
const SLOT = "2036-w01-01";
const ctx = (client = "rosa") => ({ env, client, by: 1, now: Date.now() });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
const cookie = async (as) => `s=${await mint({ sub: String(as), exp: NOW + 3600_000, ep: 0 }, SECRET)}`;

async function get(path, as = 1) {
  const res = await mf.dispatchFetch(`http://t${path}`, { headers: { Cookie: await cookie(as) }, redirect: "manual" });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

async function send(client, fields, file, as = 1) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (file) fd.append("file", new Blob([file.bytes]), file.name ?? "f.png");
  const m = new Request("http://x", { method: "POST", body: fd });   // serialized here: dispatchFetch sends a FormData as text
  const body = new Uint8Array(await m.arrayBuffer());
  const res = await mf.dispatchFetch(`http://t/${client}/thread`, { method: "POST", headers: { Cookie: await cookie(as), "Content-Type": m.headers.get("Content-Type"), "Content-Length": String(body.length) }, body, redirect: "manual" });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

const thread = async (target, client = "rosa") => (await env.DB.prepare("SELECT author, by, body, file_name, file_type FROM messages WHERE client = ? AND target = ? ORDER BY id").bind(client, target).all()).results;

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id IN ('rosa', 'acme')")
    .bind(JSON.stringify({ brand: "Rosa", cta: "Link in bio", destination: { kind: "link_in_bio" } })).run();
  await OPS.create_post(ctx(), { slot_id: SLOT, fields: {} });
  await setState(ctx(), SLOT, "BRIEFED", null, {});
  await OPS.set_files(ctx(), { slot_id: SLOT, files: { "meta.json": JSON.stringify({ title: "Clip" }) } });
  task = (await raise(ctx(), { type: "missing_spoken_lines", scope: "video", scope_key: SLOT, title: "Write the lines you say", videos: [{ slot_id: SLOT, need: { must_say: ["x"] } }] })).id;
  await OPS.create_post(ctx("acme"), { slot_id: "2036-w01-09", fields: {} });
  theirs = (await raise(ctx("acme"), { type: "missing_closing_card", scope: "account", title: "Theirs", videos: ["2036-w01-09"] })).id;
});
after(() => mf.dispose());

test("the member and the operator write on a task; both read it on its page", async () => {
  const r = await send("rosa", { target: `task:${task}`, body: "Can I say it in English?", back: `/rosa/needs/${task}` });
  assert.deepEqual([r.status, r.headers.get("Location")], [303, `/rosa/needs/${task}#thread`]);
  await send("rosa", { target: `task:${task}`, body: "Hebrew is best, the captions are Hebrew.", back: `/rosa/needs/${task}` }, null, 3);   // root: an admin, the operator
  assert.deepEqual((await thread(`task:${task}`)).map((m) => [m.author, m.by, m.body]), [["member", 1, "Can I say it in English?"], ["operator", 3, "Hebrew is best, the captions are Hebrew."]]);
  const page = (await get(`/rosa/needs/${task}`)).text;
  assert.match(page, /<li class='tmsg member'><div class=tmeta><b>You<\/b>[\s\S]*Can I say it in English\?/);
  assert.match(page, /<li class='tmsg operator'><div class=tmeta><b>Tachyon team<\/b>[\s\S]*Hebrew is best/);
  assert.match(page, /<input type=hidden name=target value='task:\d+'>/);
});

test("Tachyon's own lines: lines in, being made, ready for review", async () => {
  await mf.dispatchFetch(`http://t/rosa/needs/${task}`, { method: "POST", headers: { Cookie: await cookie(1), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ [`l:${SLOT}`]: "the x line" }).toString(), redirect: "manual" });
  assert.deepEqual((await thread(`task:${task}`)).slice(-1).map((m) => [m.author, m.body]), [["system", "Lines received for 1 video."]]);
  assert.deepEqual((await thread(`video:${SLOT}`)).map((m) => [m.author, m.body]), [["system", "Your lines are in."], ["system", "Being made now. It comes to Needs approval when it is ready."]]);
  for (const s of ["SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL"]) await setState(ctx(), SLOT, s, null, {});
  assert.equal((await thread(`video:${SLOT}`)).at(-1).body, "Ready for your review.");
  assert.match((await get(`/rosa/v/${SLOT}`)).text, /<b>Tachyon<\/b>[\s\S]*Ready for your review\./);
});

test("a file is checked by its bytes and served to the client's own people only", async () => {
  const ok = await send("rosa", { target: `video:${SLOT}`, body: "", back: `/rosa/v/${SLOT}` }, { bytes: PNG, name: "my logo.png" });
  assert.equal(ok.status, 303);
  const id = (await env.DB.prepare("SELECT id FROM messages WHERE file_key IS NOT NULL").first()).id;
  const f = await get(`/rosa/files/${id}`);
  assert.deepEqual([f.status, f.headers.get("Content-Type"), f.headers.get("X-Content-Type-Options")], [200, "image/png", "nosniff"]);
  assert.match((await get(`/rosa/v/${SLOT}`)).text, new RegExp(`<img src='/rosa/files/${id}' alt='my logo.png'`));
  const bad = await send("rosa", { target: `video:${SLOT}`, body: "", back: "/rosa" }, { bytes: new TextEncoder().encode("<script>alert(1)</script>"), name: "x.png" });
  assert.equal(bad.status, 400);
  assert.equal((await get(`/acme/files/${id}`, 3)).status, 404);   // under another client's address: not there
  assert.equal((await get(`/rosa/files/${id}`, 2)).status, 403);   // bob is nobody's member
  assert.equal((await send("rosa", { target: `video:${SLOT}`, body: "" })).status, 400);   // nothing to send
});

test("another client's task or video: nothing to read or write, whatever id is sent", async () => {
  for (const target of [`task:${theirs}`, "video:2036-w01-09", "task:999999", "video:../x", "account:rosa"]) {
    assert.equal((await send("rosa", { target, body: "hello", back: "/rosa" })).status, 404, target);
  }
  assert.deepEqual(await thread(`task:${theirs}`, "rosa"), []);
  assert.deepEqual(await thread(`task:${theirs}`, "acme"), []);
  assert.equal((await send("acme", { target: `task:${theirs}`, body: "hello", back: "/acme" })).status, 403);   // alice is no member of acme
  // only back into this client's pages
  assert.equal((await send("rosa", { target: `task:${task}`, body: "x", back: "https://evil.example/" })).headers.get("Location"), "/rosa#thread");
});

test("a double click sends the message once; a voice note must be audio, not a video", async () => {
  const before = (await thread(`video:${SLOT}`)).length;
  for (let i = 0; i < 2; i++) assert.equal((await send("rosa", { target: `video:${SLOT}`, body: "once please", back: "/rosa" })).status, 303);
  assert.equal((await thread(`video:${SLOT}`)).length, before + 1);
  const box = (b) => new Uint8Array([0, 0, 0, 0x18, ...new TextEncoder().encode(`ftyp${b}`), 0, 0, 0, 0]);
  assert.equal((await send("rosa", { target: `video:${SLOT}`, body: "", back: "/rosa" }, { bytes: box("M4A "), name: "note.m4a" })).status, 303);
  for (const b of ["isom", "mp42", "3gp4"]) assert.equal((await send("rosa", { target: `video:${SLOT}`, body: "", back: "/rosa" }, { bytes: box(b), name: `${b}.m4a` })).status, 303, b);   // what phones record
  for (const b of ["heic", "avif"]) assert.equal((await send("rosa", { target: `video:${SLOT}`, body: "", back: "/rosa" }, { bytes: box(b), name: "x.m4a" })).status, 400, b);   // a photo is no voice note
  // two different files of the same name at once are two messages; the same one sent twice is one
  const n = (await thread(`video:${SLOT}`)).length;
  await Promise.all([new Uint8Array([...PNG, 3]), new Uint8Array([...PNG, 1])].map((bytes) => send("rosa", { target: `video:${SLOT}`, body: "", back: "/rosa" }, { bytes, name: "same.png" })));
  await Promise.all([1, 2].map(() => send("rosa", { target: `video:${SLOT}`, body: "", back: "/rosa" }, { bytes: new Uint8Array([...PNG, 2]), name: "twice.png" })));
  assert.equal((await thread(`video:${SLOT}`)).length, n + 3);
});
