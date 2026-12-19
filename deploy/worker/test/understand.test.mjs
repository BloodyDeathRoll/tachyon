// A member answers in their own words (#138; src/understand.ts): free text or a voice note on a
// spoken-lines task's conversation, or their video's. Tachyon reads which lines go to which video,
// checks them with the form's rules and offers them to confirm; nothing is used until they do. Words
// it changed, or lines it can't place, go to the team, and the member need not send them again.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { blocker, raise } from "../src/blockers.ts";
import { OPS, setState } from "../src/db.ts";
import { pages } from "../src/pages/index.ts";
import { NOW, start } from "./harness.mjs";

let mf;
let env;
const ctx = (client = "rosa") => ({ env, client, by: null, now: Date.now() });
const words = (n, w = "מילה") => Array.from({ length: n }, () => w).join(" ");
const fits = (must, n = 21) => `${words(n)} ${must.join(" ")}`;
const jobs = async () => (await env.DB.prepare("SELECT count(*) AS n FROM jobs WHERE kind = 'produce'").first()).n;
const proposals = async (id) => (await env.DB.prepare("SELECT status, value, heard FROM proposals WHERE blocker_id = ? ORDER BY id").bind(id).all()).results;
const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0, 1, 2, 3, 4]);

/** pages() in Node, as user `as`, with the writer scripted: its answers in order, any other call fails. */
async function send(path, { as = 1, multipart, form }, answers = []) {
  const asked = [];
  const fetcher = async (url, init) => {
    assert.match(url, /generativelanguage\.googleapis\.com/, "only the writer is called");
    asked.push(JSON.parse(init.body).contents[0].parts);
    const a = answers.shift();
    if (!a) throw new Error("unexpected call to the writer");
    return a.status ? new Response("{}", { status: a.status }) : Response.json({ candidates: [{ content: { parts: [{ text: a.text }] } }] });
  };
  let req;
  if (multipart) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(multipart)) fd.append(k, v instanceof Uint8Array ? new Blob([v]) : v, ...(v instanceof Uint8Array ? ["note.ogg"] : []));
    const m = new Request("http://x", { method: "POST", body: fd });
    const body = new Uint8Array(await m.arrayBuffer());
    req = new Request(`http://t${path}`, { method: "POST", headers: { "Content-Type": m.headers.get("Content-Type"), "Content-Length": String(body.length) }, body });
  } else {
    req = new Request(`http://t${path}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
  }
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(as).first();
  const res = await pages(req, { ...env, GEMINI_API_KEY: "test-gemini-key" }, { waitUntil() {} }, user, new URL(req.url), Date.now(), fetcher);
  return { status: res.status, location: res.headers.get("Location"), text: await res.text(), asked, left: answers.length };
}
async function view(path, as = 1) {
  const req = new Request(`http://t${path}`);
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(as).first();
  const res = await pages(req, env, { waitUntil() {} }, user, new URL(req.url), Date.now(), async () => assert.fail("a page view calls nobody"));
  return res.text();
}

const read = (videos, unclear = false) => ({ text: JSON.stringify({ unclear, videos }) });

async function planned(slot) {
  await OPS.create_post(ctx(), { slot_id: slot, fields: { scheduled_at: "2034-03-10T06:30:00+00:00" } });
  await setState(ctx(), slot, "BRIEFED", null, {});
  await OPS.set_files(ctx(), { slot_id: slot, files: { "meta.json": JSON.stringify({ title: slot }), "caption.txt": "כיתוב\n" } });
}
async function task(key, slots, must) {
  for (const s of slots) await planned(s);
  return (await raise(ctx(), {
    type: "missing_spoken_lines", scope: "batch", scope_key: key, title: "Write the lines you say",
    videos: slots.map((slot_id, i) => ({ slot_id, need: { title: `Video ${i + 1}`, hook: "מה חדש?", must_say: must[i], words: [20, 28] } })),
  }, "system")).id;
}
const say = (target, body, answers, extra = {}) => send("/rosa/thread", { multipart: { target, body, back: `/rosa/needs/${target.split(":")[1]}`, ...extra } }, answers);

before(async () => {
  ({ mf, env } = await start());
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id IN ('rosa', 'acme')")
    .bind(JSON.stringify({ brand: "Rosa", cta: "Link in bio", destination: { kind: "link_in_bio" } })).run();
});
after(() => mf.dispose());

test("lines for two videos in one message: offered to confirm, nothing used until they do; use makes them, once", async () => {
  const must = [["שלום"], ["תודה"]];
  const t = await task("2034-W10", ["2034-w10-01", "2034-w10-02"], must);
  const [a, b] = [fits(must[0]), fits(must[1])];
  const msg = `לסרטון הראשון: ${a}\nולשני: ${b}`;
  const r = await say(`task:${t}`, msg, [read([{ video: 1, lines: a }, { video: 2, lines: b }])]);
  assert.equal(r.status, 303);
  assert.match(r.asked[0][0].text, /Video 1: Video 1\n  on screen as they start: מה חדש\?\n  must say: שלום\n  20 to 28 words/);
  assert.match(r.asked[0][0].text, /never change, add, fix or translate a word/);
  const [p] = await proposals(t);
  assert.equal(p.status, "pending");
  assert.deepEqual(JSON.parse(p.value).map((v) => v.text), [a, b]);
  assert.deepEqual((await blocker(ctx(), t)).videos.map((v) => v.resolved_at), [null, null]);   // nothing used yet
  const before = await jobs();
  const page = await view(`/rosa/needs/${t}`);
  assert.match(page, /Here is what I understood\. Use it\?/);
  assert.match(page, /<button class='btn pri' name=do value=use>Use these lines<\/button>/);
  const id = (await env.DB.prepare("SELECT id FROM proposals WHERE blocker_id = ?").bind(t).first()).id;
  const use = await send(`/rosa/needs/${t}/apply`, { form: { proposal: id, do: "use", key: "u-1", back: `/rosa/needs/${t}` } });
  assert.equal(use.status, 303);
  assert.match(use.location, /^\/rosa\/needs\/\d+\?got=2/);
  assert.equal((await blocker(ctx(), t)).status, "resolved");
  assert.equal(await jobs(), before + 2);
  assert.equal((await proposals(t))[0].status, "applied");
  await send(`/rosa/needs/${t}/apply`, { form: { proposal: id, do: "use", key: "u-2", back: `/rosa/needs/${t}` } });   // a second click
  assert.equal(await jobs(), before + 2);   // nothing twice
});

test("lines read but not fitting: what to change, in Hebrew; only the ones that fit are offered", async () => {
  const must = [["אחד"], ["שתיים"]];
  const t = await task("2034-W11", ["2034-w11-01", "2034-w11-02"], must);
  const short = `${words(10)} אחד`;
  const ok = fits(must[1]);
  await say(`task:${t}`, `${short}\n${ok}`, [read([{ video: 1, lines: short }, { video: 2, lines: ok }])]);
  assert.deepEqual(JSON.parse((await proposals(t))[0].value).map((v) => v.slot_id), ["2034-w11-02"]);
  assert.match(await view(`/rosa/needs/${t}`), /Video 1: יש כאן 11 מילים וצריך 20 עד 28: הוסיפו עוד 9\./);
});

test("words Tachyon would change, or lines it can't place: the team takes it, the member need not send it again", async () => {
  const must = [["ים"]];
  const t = await task("2034-W12", ["2034-w12-01"], must);
  const theirs = fits(must[0]);
  await say(`task:${t}`, theirs, [read([{ video: 1, lines: `${theirs} ועוד מילה` }])]);   // words they did not write
  let b = await blocker(ctx(), t);
  assert.equal(b.status, "escalated");
  assert.deepEqual(await proposals(t), []);
  assert.match(await view(`/rosa/needs/${t}`), /I passed this to the Tachyon team\. They(&#39;|')ll answer you here\. You don(&#39;|')t need to send it again\./);
  const t2 = await task("2034-W13", ["2034-w13-01"], [["חול"]]);
  await say(`task:${t2}`, "אני לא בטוח מה לכתוב", [read([], true)]);
  assert.equal((await blocker(ctx(), t2)).status, "escalated");
  const queue = await view("/admin/needs", 3);
  assert.ok(queue.includes(`/rosa/needs/${t2}`), "the operator sees it in the queue");
  b = await blocker(ctx(), t);
  const again = await say(`task:${t}`, "עוד משהו", [read([], true)]);   // escalated already: not escalated twice
  assert.equal(again.status, 303);
  assert.equal((await env.DB.prepare("SELECT count(*) n FROM blocker_events WHERE blocker_id = ? AND what = 'status'").bind(t).first()).n, 1);
});

test("not right: set aside, nothing used", async () => {
  const must = [["רוח"]];
  const t = await task("2034-W14", ["2034-w14-01"], must);
  const l = fits(must[0]);
  await say(`task:${t}`, l, [read([{ video: 1, lines: l }])]);
  const id = (await env.DB.prepare("SELECT id FROM proposals WHERE blocker_id = ?").bind(t).first()).id;
  await send(`/rosa/needs/${t}/apply`, { form: { proposal: id, do: "dismiss", key: "x-1", back: `/rosa/needs/${t}` } });
  assert.equal((await proposals(t))[0].status, "dismissed");
  assert.equal((await blocker(ctx(), t)).videos[0].resolved_at, null);
  const page = await view(`/rosa/needs/${t}`);
  assert.match(page, /Set aside\. Write it again here, or use the boxes above\./);
  assert.doesNotMatch(page, /name=do value=use/);
});

test("a voice note: heard, shown as heard, then read the same way", async () => {
  const must = [["גל"]];
  const t = await task("2034-W15", ["2034-w15-01"], must);
  const l = fits(must[0]);
  const r = await say(`task:${t}`, "", [{ text: l }, read([{ video: 1, lines: l }])], { file: OGG });
  assert.equal(r.left, 0);
  assert.deepEqual(r.asked[0][1].inline_data.mime_type, "audio/ogg");   // the note itself, by its bytes
  assert.equal(r.asked[0][1].inline_data.data, Buffer.from(OGG).toString("base64"));
  const [p] = await proposals(t);
  assert.equal(p.heard, l);
  assert.match(await view(`/rosa/needs/${t}`), /<p class=theard><small>I heard<\/small>/);
});

test("on the video's own conversation: read for the task that holds it", async () => {
  const must = [["שמש"]];
  const t = await task("2034-W16", ["2034-w16-01"], must);
  const l = fits(must[0]);
  await send("/rosa/thread", { multipart: { target: "video:2034-w16-01", body: l, back: "/rosa/v/2034-w16-01" } }, [read([{ video: 1, lines: l }])]);
  assert.equal((await proposals(t)).length, 1);
  assert.match(await view("/rosa/v/2034-w16-01"), /Here is what I understood\. Use it\?/);
});

test("the operator's messages, an image, or a closed task: nothing is read", async () => {
  const t = await task("2034-W17", ["2034-w17-01"], [["ענן"]]);
  const op = await send("/rosa/thread", { as: 3, multipart: { target: `task:${t}`, body: "נסו ככה", back: `/rosa/needs/${t}` } });
  assert.equal(op.status, 303);   // the operator is not read: no call to the writer
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  assert.equal((await say(`task:${t}`, "", [], { file: png })).status, 303);   // an image alone: a person looks at it
  await env.DB.prepare("UPDATE blockers SET status = 'resolved' WHERE id = ?").bind(t).run();
  assert.equal((await say(`task:${t}`, fits(["ענן"]), [])).status, 303);   // a closed task: nothing to read for
  assert.deepEqual(await proposals(t), []);
});

test("another account's proposal: 404, and nothing used", async () => {
  const must = [["סלע"]];
  const t = await task("2034-W18", ["2034-w18-01"], must);
  const l = fits(must[0]);
  await say(`task:${t}`, l, [read([{ video: 1, lines: l }])]);
  const id = (await env.DB.prepare("SELECT id FROM proposals WHERE blocker_id = ?").bind(t).first()).id;
  await env.DB.prepare("INSERT INTO memberships (user, client) VALUES (2, 'acme') ON CONFLICT DO NOTHING").run();
  const theirs = await send(`/acme/needs/${t}/apply`, { as: 2, form: { proposal: id, do: "use", key: "o-1" } });
  assert.equal(theirs.status, 404);
  assert.equal((await proposals(t))[0].status, "pending");
});

test("the writer can't be reached: nothing is decided, the message stands for the team", async () => {
  const t = await task("2034-W19", ["2034-w19-01"], [["אור"]]);
  const r = await say(`task:${t}`, fits(["אור"]), [{ status: 503 }, { status: 503 }]);
  assert.equal(r.status, 303);
  assert.equal((await blocker(ctx(), t)).status, "open");
  assert.deepEqual(await proposals(t), []);
});

test("the same message sent again (a double click): read once, one proposal", async () => {
  const t = await task("2034-W20", ["2034-w20-01"], [["דגל"]]);
  const l = fits(["דגל"]);
  const first = await say(`task:${t}`, l, [read([{ video: 1, lines: l }])]);
  const again = await say(`task:${t}`, l, []);   // no call to the writer: any call fails the test
  assert.deepEqual([first.status, again.status], [303, 303]);
  assert.equal(again.asked.length, 0);   // not read again
  assert.equal((await proposals(t)).length, 1);
});

test("only an unbroken run of their own words, as they wrote them; never words dropped, joined or offered twice", async () => {
  const t = await task("2034-W21", ["2034-w21-01", "2034-w21-02"], [["כן"], ["לא"]]);
  const one = fits(["כן"]);
  const msg = `${one} אף פעם לא אומר את זה`;
  await say(`task:${t}`, msg, [read([{ video: 1, lines: `${one} אומר את זה` }])]);   // "never" dropped from the middle
  assert.equal((await blocker(ctx(), t)).status, "escalated");
  const t2 = await task("2034-W22", ["2034-w22-01", "2034-w22-02"], [["אש"], ["אש"]]);
  const same = fits(["אש"]);
  await say(`task:${t2}`, same, [read([{ video: 1, lines: same }, { video: 2, lines: same }])]);   // one text for two videos
  assert.equal((await blocker(ctx(), t2)).status, "escalated");
  const t3 = await task("2034-W23", ["2034-w23-01"], [["מים"]]);
  const written = `${words(10)}, ${words(10)}! מים.`;
  await say(`task:${t3}`, `הנה: ${written}`, [read([{ video: 1, lines: `${words(20)} מים` }])]);   // the writer dropped the punctuation
  assert.equal(JSON.parse((await proposals(t3))[0].value)[0].text, written);   // offered as they wrote it
});

test("a thanks or an OK: nothing happens, the task stays theirs", async () => {
  const t = await task("2034-W24", ["2034-w24-01"], [["עץ"]]);
  const r = await say(`task:${t}`, "תודה!", [{ text: JSON.stringify({ nothing: true, unclear: false, videos: [] }) }]);
  assert.equal(r.status, 303);
  assert.equal((await blocker(ctx(), t)).status, "open");
  assert.doesNotMatch(await view(`/rosa/needs/${t}`), /I passed this to the Tachyon team/);
});

test("a confirm after the videos got their lines another way: nothing changed, and it says so", async () => {
  const t = await task("2034-W25", ["2034-w25-01"], [["ירח"]]);
  const l = fits(["ירח"]);
  await say(`task:${t}`, l, [read([{ video: 1, lines: l }])]);
  const id = (await env.DB.prepare("SELECT id FROM proposals WHERE blocker_id = ?").bind(t).first()).id;
  await env.DB.prepare("UPDATE blocker_videos SET resolved_at = ? WHERE blocker_id = ?").bind(Date.now(), t).run();   // answered in the form meanwhile
  await send(`/rosa/needs/${t}/apply`, { form: { proposal: id, do: "use", key: "late-1", back: `/rosa/needs/${t}` } });
  assert.equal((await proposals(t))[0].status, "dismissed");
  assert.match(await view(`/rosa/needs/${t}`), /Those videos have their lines already: nothing was changed\./);
});

test("the writer too slow or unreachable: nothing is decided", async () => {
  const t = await task("2034-W26", ["2034-w26-01"], [["כוכב"]]);
  const req = new Request("http://x", { method: "POST", body: (() => { const f = new FormData(); f.append("target", `task:${t}`); f.append("body", fits(["כוכב"])); f.append("back", `/rosa/needs/${t}`); return f; })() });
  const body = new Uint8Array(await req.arrayBuffer());
  const r = new Request("http://t/rosa/thread", { method: "POST", headers: { "Content-Type": req.headers.get("Content-Type"), "Content-Length": String(body.length) }, body });
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = 1").first();
  const res = await pages(r, { ...env, GEMINI_API_KEY: "k" }, { waitUntil() {} }, user, new URL(r.url), Date.now(), async () => { throw new DOMException("timed out", "TimeoutError"); });
  assert.equal(res.status, 303);
  assert.equal((await blocker(ctx(), t)).status, "open");
  assert.deepEqual(await proposals(t), []);
});

test("lines never run from what was typed into what was heard, or reuse another video's words; a line break is only a line break; Tachyon answers where the member wrote", async () => {
  const t = await task("2034-W27", ["2034-w27-01"], [["גשם"]]);
  const typed = words(12);
  const heard = `${words(9)} גשם`;
  await say(`task:${t}`, typed, [{ text: heard }, read([{ video: 1, lines: `${typed} ${heard}` }])], { file: OGG });   // runs over the two
  assert.equal((await blocker(ctx(), t)).status, "escalated");
  const tb = await task("2034-W30", ["2034-w30-01"], [["ברק"]]);
  const wrapped = `${words(11)}\n${words(10)} ברק`;
  await say(`task:${tb}`, wrapped, [read([{ video: 1, lines: wrapped.replace("\n", " ") }])]);   // one video's lines over two lines
  assert.equal(JSON.parse((await proposals(tb))[0].value)[0].text, wrapped.replace("\n", " "));
  const t2 = await task("2034-W28", ["2034-w28-01", "2034-w28-02"], [["רוח"], ["רוח"]]);
  const l = `${fits(["רוח"])} ועוד`;
  await say(`task:${t2}`, l, [read([{ video: 1, lines: l }, { video: 2, lines: fits(["רוח"]) }])]);   // the second inside the first
  assert.equal((await blocker(ctx(), t2)).status, "escalated");
  const t3 = await task("2034-W29", ["2034-w29-01"], [["חוף"]]);
  const c = fits(["חוף"]);
  await send("/rosa/thread", { multipart: { target: "video:2034-w29-01", body: c, back: "/rosa/v/2034-w29-01" } }, [read([{ video: 1, lines: c }])]);
  const id = (await env.DB.prepare("SELECT id FROM proposals WHERE blocker_id = ?").bind(t3).first()).id;
  await send(`/rosa/needs/${t3}/apply`, { form: { proposal: id, do: "dismiss", key: "w-1", back: "/rosa/v/2034-w29-01" } });
  assert.match(await view("/rosa/v/2034-w29-01"), /Set aside\. Write it again here/);   // on the video's own conversation
});

// the closing card in a sentence: acme, bob's account, starts with no card
const card = async () => JSON.parse((await env.DB.prepare("SELECT json_extract(grants, '$.closing_card') c FROM clients WHERE id = 'acme'").first()).c ?? "null");
const cardRead = (o) => ({ text: JSON.stringify({ nothing: false, unclear: false, ...o }) });
async function cardTask(type = "missing_closing_card", slot = "2034-w40-01") {
  await env.DB.prepare("INSERT INTO memberships (user, client) VALUES (2, 'acme') ON CONFLICT DO NOTHING").run();
  await OPS.create_post(ctx("acme"), { slot_id: slot, fields: { scheduled_at: "2034-10-01T06:30:00+00:00" } });
  await setState(ctx("acme"), slot, "BRIEFED", null, {});
  return (await raise(ctx("acme"), { type, scope: "account", title: "Define your closing card", videos: [slot] }, "system")).id;
}
const sayAcme = (t, body, answers) => send("/acme/thread", { as: 2, multipart: { target: `task:${t}`, body, back: `/acme/needs/${t}` } }, answers);
const viewAcme = (path) => view(path, 2);

test("the closing card in a sentence: their own words, checked by the card's rules, used only when they confirm", async () => {
  await env.DB.prepare("UPDATE clients SET grants = json_remove(COALESCE(grants, '{}'), '$.closing_card') WHERE id = 'acme'").run();
  const t = await cardTask();
  const msg = "השם הוא Studio Acme, הכפתור Book a call, שיוביל לאתר acme.example/book, ואני @acme.studio";
  const r = await sayAcme(t, msg, [cardRead({ brand: "Studio Acme", cta: "Book a call", leads_to: "website_url", address: "acme.example/book", handle: "@acme.studio" })]);
  assert.equal(r.status, 303);
  assert.equal(await card(), null);   // nothing saved yet
  const page = await viewAcme(`/acme/needs/${t}`);
  assert.match(page, /Here is what I understood\. Use it\?/);
  assert.match(page, /<b>Leads to<\/b><p dir=auto>Website: https:\/\/acme\.example\/book<\/p>/);
  assert.match(page, /name=do value=use>Use this card<\/button>/);
  const id = (await env.DB.prepare("SELECT id FROM proposals WHERE blocker_id = ?").bind(t).first()).id;
  const use = await send(`/acme/needs/${t}/apply`, { as: 2, form: { proposal: id, do: "use", key: "c-1", back: `/acme/needs/${t}` } });
  assert.equal(use.status, 303);
  const saved = await card();
  assert.deepEqual([saved.brand, saved.cta, saved.destination, saved.handle], ["Studio Acme", "Book a call", { kind: "website_url", value: "https://acme.example/book" }, "@acme.studio"]);
  assert.equal((await blocker(ctx("acme"), t)).status, "resolved");
  assert.equal((await proposals(t))[0].status, "applied");
});

test("the card: only the link is missing, the rest is kept; words not theirs go to the team; what doesn't fit says so", async () => {
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id = 'acme'")
    .bind(JSON.stringify({ brand: "Studio Acme", cta: "Book a call", destination: { kind: "other", value: "" }, colors: ["#112233"], font: "Inter" })).run();
  const t = await cardTask("missing_link_or_destination", "2034-w41-01");
  await sayAcme(t, "בביו", [cardRead({ leads_to: "link_in_bio" })]);
  const id = (await env.DB.prepare("SELECT id FROM proposals WHERE blocker_id = ?").bind(t).first()).id;
  await send(`/acme/needs/${t}/apply`, { as: 2, form: { proposal: id, do: "use", key: "c-2", back: `/acme/needs/${t}` } });
  const saved = await card();
  assert.deepEqual([saved.brand, saved.cta, saved.destination, saved.colors, saved.font], ["Studio Acme", "Book a call", { kind: "link_in_bio" }, ["#112233"], "Inter"]);
  await env.DB.prepare("UPDATE clients SET grants = json_remove(grants, '$.closing_card') WHERE id = 'acme'").run();
  const t2 = await cardTask("missing_closing_card", "2034-w42-01");
  await sayAcme(t2, "Studio Acme, Book now", [cardRead({ brand: "Studio Acme", cta: "Book a call now", leads_to: "link_in_bio" })]);   // a word they did not write
  assert.equal((await blocker(ctx("acme"), t2)).status, "escalated");
  const t3 = await cardTask("missing_closing_card", "2034-w43-01");
  await sayAcme(t3, "Studio Acme, Write me, וואטסאפ 123", [cardRead({ brand: "Studio Acme", cta: "Write me", leads_to: "whatsapp", address: "123" })]);
  assert.deepEqual(await proposals(t3), []);
  assert.match(await viewAcme(`/acme/needs/${t3}`), /Almost: Write the number with its country code, digits only\./);
});

test("the card: names keep their own punctuation; only what wraps a value is trimmed", async () => {
  const { theirs, unwrap } = await import("../src/understand.ts");
  assert.equal(theirs("Ben Jerry's", "the name is Ben & Jerry's, thanks"), "Ben & Jerry's,");   // the "&" between is theirs too
  assert.equal(unwrap("Ben & Jerry's,"), "Ben & Jerry's");
  assert.equal(unwrap("Acme (US)"), "Acme (US)");
  assert.equal(unwrap("(Acme"), "Acme");
  assert.equal(unwrap("Yahoo!"), "Yahoo!");
  assert.equal(unwrap("@acme_"), "@acme_");
  assert.equal(unwrap("“Book a call”."), "Book a call");
  assert.equal(unwrap("acme.example/book,"), "acme.example/book");
});

test("the card: confirmed over the card as it is then, not as it was read; an address with nowhere to lead goes to the team; a thanks is left alone", async () => {
  await env.DB.prepare("UPDATE clients SET grants = json_set(COALESCE(grants, '{}'), '$.closing_card', json(?)) WHERE id = 'acme'")
    .bind(JSON.stringify({ brand: "Studio Acme", cta: "Book a call", destination: { kind: "other", value: "" } })).run();
  const t = await cardTask("missing_link_or_destination", "2034-w44-01");
  await sayAcme(t, "בביו", [cardRead({ leads_to: "link_in_bio" })]);
  const id = (await env.DB.prepare("SELECT id FROM proposals WHERE blocker_id = ?").bind(t).first()).id;
  await env.DB.prepare("UPDATE clients SET grants = json_set(grants, '$.closing_card.cta', 'Join the class') WHERE id = 'acme'").run();   // changed in another tab meanwhile
  await send(`/acme/needs/${t}/apply`, { as: 2, form: { proposal: id, do: "use", key: "c-3", back: `/acme/needs/${t}` } });
  const saved = await card();
  assert.deepEqual([saved.cta, saved.destination], ["Join the class", { kind: "link_in_bio" }]);   // theirs from the other tab stands
  await env.DB.prepare("UPDATE clients SET grants = json_remove(grants, '$.closing_card') WHERE id = 'acme'").run();
  const t2 = await cardTask("missing_closing_card", "2034-w45-01");
  await sayAcme(t2, "Studio Acme acme.example", [cardRead({ brand: "Studio Acme", address: "acme.example" })]);   // an address, nowhere it leads
  assert.equal((await blocker(ctx("acme"), t2)).status, "escalated");
  await env.DB.prepare("UPDATE blockers SET status = 'resolved' WHERE id = ?").bind(t2).run();   // one card task an account: a new one for the next
  const t3 = await cardTask("missing_closing_card", "2034-w46-01");
  assert.notEqual(t3, t2);
  await sayAcme(t3, "תודה", [{ text: JSON.stringify({ nothing: true }) }]);   // the model leaves "unclear" out
  assert.equal((await blocker(ctx("acme"), t3)).status, "open");
});

test("the card: the same place it leads, without an address, keeps the address it has", async () => {
  const { cardFields } = await import("../src/understand.ts");
  const grants = { closing_card: { brand: "A", cta: "B", destination: { kind: "website_url", value: "https://a.example" } } };
  assert.equal(cardFields({ kind: "website_url" }, grants).value, "https://a.example");
  assert.equal(cardFields({ kind: "whatsapp" }, grants).value, "");   // a new place: its address is asked for
  assert.equal(cardFields({ kind: "website_url", value: "https://b.example" }, grants).value, "https://b.example");
});
