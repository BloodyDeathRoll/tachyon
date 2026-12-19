// Edit requests made on a video page are saved on that video's conversation, in the asker's name
// (#187): a note to edit it, Generate New, a song swap, its own closing card. A double click is one
// message, and a message that can't be saved never stops the request.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { OPS, setState } from "../src/db.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const ctx = () => ({ env, client: "rosa", by: 1, now: Date.now() });
const cookie = async (as) => `s=${await mint({ sub: String(as), exp: NOW + 3600_000, ep: 0 }, SECRET)}`;

async function post(path, fields, as = 1) {
  const res = await mf.dispatchFetch(`http://t${path}`, { method: "POST", headers: { Cookie: await cookie(as), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString(), redirect: "manual" });
  return { status: res.status, text: await res.text() };
}

const thread = async (slot) => (await env.DB.prepare("SELECT author, by, body FROM messages WHERE client = 'rosa' AND target = ? AND author != 'system' ORDER BY id").bind(`video:${slot}`).all()).results.map((m) => [m.author, m.by, m.body]);
const jobs = async (slot, kind) => (await env.DB.prepare("SELECT COUNT(*) n FROM jobs WHERE client = 'rosa' AND slot_id = ? AND kind = ?").bind(slot, kind).first()).n;

async function video(slot) {
  await OPS.create_post(ctx(), { slot_id: slot, fields: {} });
  for (const s of ["BRIEFED", "SCRIPTED", "RENDERED", "QA", "NEEDS_APPROVAL"]) await setState(ctx(), slot, s, null, {});
  await OPS.set_files(ctx(), { slot_id: slot, files: { "meta.json": JSON.stringify({ title: "Clip", film: { engine: "html" } }) } });
}

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id = 'rosa'")
    .bind(JSON.stringify({ brand: "Rosa", cta: "Link in bio", destination: { kind: "link_in_bio" } })).run();
  await env.MEDIA.put("rosa/music/tracks.json", JSON.stringify({ ig_queries: [], tracks: [{ id: "lib1", title: "Old Steel", artist: "AlexGrohl", file: "old-steel.mp3" }] }));
});
after(() => mf.dispose());

test("a note to edit the video is saved on its conversation, once for a double click", async () => {
  await video("er-1");
  for (let i = 0; i < 2; i++) await post("/rosa/v/er-1/decide", { action: "reject", notes: "Make the opening title bigger" });
  assert.deepEqual(await thread("er-1"), [["member", 1, "Edit request: Make the opening title bigger"]]);
  assert.equal(await jobs("er-1", "revise"), 1);
});

test("the operator's request is saved in the operator's name", async () => {
  await video("er-2");
  await post("/rosa/v/er-2/decide", { action: "reject", notes: "Cut the last shot" }, 3);   // root: an admin, the operator
  assert.deepEqual(await thread("er-2"), [["operator", 3, "Edit request: Cut the last shot"]]);
});

test("Generate New, a song swap and the video's own closing card are each saved", async () => {
  await video("er-3");
  await post("/rosa/v/er-3/track", { track: "lib1" });
  await post("/rosa/v/er-3/card", { brand: "Rosa", cta: "Join the workshop", kind: "website_url", value: "https://rosa.surf/workshop" });
  await post("/rosa/v/er-3/card", { reset: "1" });
  await post("/rosa/v/er-3/decide", { action: "generate", prompt: "A sunrise session at the point", engine: "html" });
  assert.deepEqual((await thread("er-3")).filter((m) => m[0] === "member").map((m) => m[2]), [
    "Edit request: swap the song to AlexGrohl – Old Steel",
    "Edit request: this video's own closing card: Rosa · \"Join the workshop\" · leads to https://rosa.surf/workshop",
    "Edit request: use the account's closing card again",
    "Edit request: generate a new video: A sunrise session at the point",
  ]);
});

test("a request whose message can't be saved still goes through", async () => {
  await video("er-4");
  await env.DB.prepare("CREATE TRIGGER no_msgs BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'down'); END").run();
  try {
    const r = await post("/rosa/v/er-4/decide", { action: "reject", notes: "Brighter" });
    assert.equal(r.status, 303);
    assert.equal(await jobs("er-4", "revise"), 1);
  } finally {
    await env.DB.prepare("DROP TRIGGER no_msgs").run();
  }
  assert.deepEqual(await thread("er-4"), []);
});
