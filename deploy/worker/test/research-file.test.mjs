// The research as one file (src/pages/setup.ts): Export hands out everything Tachyon holds about
// a client's industry; Import takes such a file (or the client's own) in place of the study.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
const SHORT = "Nomad sells a habit.\n\n## Ecosystem\n- The money is in subscriptions.\n\n## Open questions\n- Is Nomad certified organic?\n";
const LONG = "# Nomad Coffee: industry file\n\n## 1  Ecosystem\n\nA roaster sells on three channels. [1]\n\n[1] https://nomadcoffee.example/wholesale · read 14 Nov 2026\n\n## Answers from the operator\n\n- May we show the price? Yes\n";
before(async () => {
  ({ mf, env } = await start());
  await env.DB.batch([
    env.DB.prepare("INSERT INTO clients (id, name, status, ig_username, created_at) VALUES ('nomad', 'Nomad Coffee', 'active', 'nomad.coffee', ?), ('atlas', 'Atlas Bikes', 'setup', NULL, ?)").bind(NOW, NOW),
    env.DB.prepare("INSERT INTO memberships (user, client) VALUES (1, 'nomad'), (1, 'atlas')"),
    env.DB.prepare("INSERT INTO client_intake (client, industry, summary, notes, sources, answers, updated_by, updated_at) VALUES ('nomad', 'Specialty coffee', 'Roasts in Lisbon.', 'No health claims.', ?, '{}', 1, ?)").bind(JSON.stringify([{ type: "Website", url: "https://nomadcoffee.example/", note: "The shop" }]), NOW),
    env.DB.prepare("INSERT INTO client_files (client, name, text, version, updated_by, updated_at) VALUES ('nomad', 'industry.md', ?, 1, 3, ?), ('nomad', 'industry-short.md', ?, 1, 3, ?)").bind(LONG, NOW, SHORT, NOW),
  ]);
});
after(() => mf.dispose());

const cookie = async (id) => `s=${await mint({ sub: String(id), exp: NOW + 3600_000, ep: 0 }, SECRET)}`;
async function get(path, as = 1) {
  return mf.dispatchFetch(`http://t${path}`, { headers: { Cookie: await cookie(as) }, redirect: "manual" });
}
/** A multipart POST with its bytes, as a browser sends them (Miniflare's dispatchFetch loses a FormData's). */
async function post(path, fields, as = 1) {
  const fd = new FormData();
  for (const [k, v] of fields) fd.append(k, ...(Array.isArray(v) ? v : [v]));
  const req = new Request("http://t/", { method: "POST", body: fd });
  const res = await mf.dispatchFetch(`http://t${path}`, { method: "POST", headers: { Cookie: await cookie(as), "Content-Type": req.headers.get("Content-Type") }, body: Buffer.from(await req.arrayBuffer()), redirect: "manual" });
  return { status: res.status, text: await res.text(), location: res.headers.get("Location") };
}

test("Export: the business, the summary and the industry file, as one file to download", async () => {
  const page = await (await get("/nomad/setup")).text();
  assert.match(page, /<a class='btn sec' href='\/nomad\/setup\/export' download>.*?Export<\/a>/);
  const res = await get("/nomad/setup/export");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "text/markdown; charset=utf-8");
  assert.equal(res.headers.get("Content-Disposition"), 'attachment; filename="nomad-research.md"');
  const text = await res.text();
  assert.ok(text.startsWith("# Nomad Coffee: research file\n\nExported from Tachyon on "));
  assert.match(text, /\n\n## The business\n\nIndustry: Specialty coffee\nSummary: Roasts in Lisbon\.\nNotes: No health claims\.\nInstagram: @nomad\.coffee\nSources given:\n- Website: https:\/\/nomadcoffee\.example\/ \(The shop\)\n\n## In one line\n\nNomad sells a habit\.\n\n## Summary\n\n### Ecosystem\n- The money is in subscriptions\.\n\n## Questions still open\n\n- Is Nomad certified organic\?\n\n---\n\n# Nomad Coffee: industry file\n\n## 1 {2}Ecosystem\n/);
  assert.ok(text.endsWith("## Answers from the operator\n\n- May we show the price? Yes\n"));
  assert.equal((await get("/nomad/setup/export", 2)).status, 403); // bob is no member
  assert.equal((await get("/atlas/setup/export")).status, 404); // nothing learned yet
});

test("Import: a research file in place of the study; the PC's job is told which source it is", async () => {
  const page = await (await get("/atlas/setup")).text();
  assert.match(page, /<h2>Have the research already\?<\/h2>/);
  assert.match(page, /<input type=file name=research accept='\.md,\.markdown,\.txt,\.pdf'/);
  assert.match(page, /<button class='btn sec' name=action value=import>.*?Import<\/button>/);
  // no file, a file Claude cannot read: refused, nothing queued
  assert.equal((await post("/atlas/setup", [["action", "import"]])).status, 400);
  assert.equal((await post("/atlas/setup", [["action", "import"], ["research", [new Blob(["x"]), "study.docx"]]])).status, 400);
  assert.equal((await env.DB.prepare("SELECT status FROM clients WHERE id = 'atlas'").first()).status, "setup");
  // the file: kept as a source, the study starts without the business fields
  const exported = await (await get("/nomad/setup/export")).text();
  let r = await post("/atlas/setup", [["action", "import"], ["url", "atlasbikes.example"], ["type", "Website"], ["research", [new Blob([exported]), "nomad research.md"]]]);
  assert.equal(r.status, 303);
  assert.equal((await env.DB.prepare("SELECT status FROM clients WHERE id = 'atlas'").first()).status, "learning");
  const job = await env.DB.prepare("SELECT * FROM jobs WHERE client = 'atlas' AND kind = 'learn'").first();
  const payload = JSON.parse(job.payload);
  assert.equal(payload.import, 1);
  assert.deepEqual(payload.sources, [{ type: "Website", url: "https://atlasbikes.example/", note: "" }, { type: "Research file", file: "nomad research.md", n: 1 }]);
  // the PC fetches it as any uploaded source
  const pc = await mf.dispatchFetch("http://t/api/intake/atlas/1", { headers: { Authorization: `Bearer ${await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET)}` } });
  assert.equal(await pc.text(), exported);
  // stopped, then another file: it takes the place of the first
  await post("/atlas/setup", [["action", "stop"]]);
  r = await post("/atlas/setup", [["action", "import"], ["research", [new Blob(["# mine"]), "mine.txt"]]]);
  assert.equal(r.status, 303);
  const intake = JSON.parse((await env.DB.prepare("SELECT sources FROM client_intake WHERE client = 'atlas'").first()).sources);
  assert.deepEqual(intake.map((s) => [s.type, s.file ?? s.url]), [["Website", "https://atlasbikes.example/"], ["Research file", "mine.txt"]]);
});

const sourcesOf = async (client) => JSON.parse((await env.DB.prepare("SELECT sources FROM client_intake WHERE client = ?").bind(client).first()).sources);
const stored = async (client) => (await env.MEDIA.list({ prefix: `${client}/intake/` })).objects.map((o) => o.key).sort();

test("Import: only while the client is being set up; a .pdf is a research file; a file may be 25 MB at most", async () => {
  // an active client has no import
  let r = await post("/nomad/setup", [["action", "import"], ["research", [new Blob(["# x"]), "x.md"]]]);
  assert.equal(r.status, 400);
  assert.match(r.text, /not possible while the client is active/);
  // atlas is learning from mine.txt: the same answer until it is stopped
  r = await post("/atlas/setup", [["action", "import"], ["research", [new Blob(["%PDF-1.7"]), "Study 2026.pdf"]]]);
  assert.equal(r.status, 400);
  await post("/atlas/setup", [["action", "stop"]]);
  // too large: refused before anything is stored or removed
  const before = { sources: await sourcesOf("atlas"), files: await stored("atlas") };
  r = await post("/atlas/setup", [["action", "import"], ["research", [new Blob([new Uint8Array(25 * 1024 * 1024 + 1)]), "big.md"]]]);
  assert.equal(r.status, 413);
  assert.deepEqual({ sources: await sourcesOf("atlas"), files: await stored("atlas") }, before);
  // a .pdf: taken, in place of mine.txt, whose object goes once the intake names the new one
  r = await post("/atlas/setup", [["action", "import"], ["research", [new Blob(["%PDF-1.7"]), "Study 2026.pdf"]]]);
  assert.equal(r.status, 303);
  const now = await sourcesOf("atlas");
  assert.deepEqual(now.map((s) => [s.type, s.file ?? s.url, Boolean(s.research)]), [["Website", "https://atlasbikes.example/", false], ["Research file", "Study 2026.pdf", true]]);
  assert.deepEqual(await stored("atlas"), [now[1].key]);
  assert.equal(JSON.parse((await env.DB.prepare("SELECT payload FROM jobs WHERE client = 'atlas' AND kind = 'learn' AND state = 'queued'").first()).payload).import, 1);
});

test("Import: one that is refused leaves the last research file where it was", async () => {
  // a client whose list is full without its research file (not reachable from the page): the import is refused
  const full = Array.from({ length: 20 }, (_, n) => ({ type: "Website", url: `https://crate.example/${n}`, note: "" }));
  await env.MEDIA.put("crate/intake/old", "# the last study");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO clients (id, name, status, created_at) VALUES ('crate', 'Crate', 'setup', ?)").bind(NOW),
    env.DB.prepare("INSERT INTO memberships (user, client) VALUES (1, 'crate')"),
    env.DB.prepare("INSERT INTO client_intake (client, industry, summary, notes, sources, answers, updated_by, updated_at) VALUES ('crate', '', '', '', ?, '{}', 1, ?)").bind(JSON.stringify([...full, { type: "Research file", file: "old.md", key: "crate/intake/old", size: 16, research: true }]), NOW),
  ]);
  const r = await post("/crate/setup", [["action", "import"], ["research", [new Blob(["# new"]), "new.md"]]]);
  assert.equal(r.status, 400);
  assert.match(r.text, /at most 20 sources/);
  assert.deepEqual(await stored("crate"), ["crate/intake/old"]);
  // a document sent along with a refused import is not left in the store either
  await env.DB.prepare("UPDATE client_intake SET sources = ? WHERE client = 'crate'").bind(JSON.stringify(full.slice(0, 19))).run();
  const two = await post("/crate/setup", [["action", "import"], ["file", [new Blob(["a menu"]), "menu.txt"]], ["research", [new Blob(["# new"]), "new.md"]]]);
  assert.equal(two.status, 400); // the document is stored as the 20th source, then there is no room for the research file
  assert.deepEqual(await stored("crate"), ["crate/intake/old"]);
  assert.equal((await sourcesOf("crate")).length, 19);
  await env.DB.prepare("UPDATE client_intake SET sources = ? WHERE client = 'crate'").bind(JSON.stringify([...full, { type: "Research file", file: "old.md", key: "crate/intake/old", size: 16, research: true }])).run();
  assert.equal((await sourcesOf("crate")).at(-1).key, "crate/intake/old");
  assert.equal((await env.DB.prepare("SELECT status FROM clients WHERE id = 'crate'").first()).status, "setup");
  // the list filled to its last place: 18 sources, a document sent along, and the new file in the place of the old
  await env.DB.prepare("UPDATE client_intake SET sources = ? WHERE client = 'crate'").bind(JSON.stringify([...full.slice(0, 17), { type: "Research file", file: "old.md", key: "crate/intake/old", size: 16, research: true }, full[17]])).run();
  assert.equal((await post("/crate/setup", [["action", "import"], ["file", [new Blob(["a menu"]), "menu.txt"]], ["research", [new Blob(["# new"]), "new.md"]]])).status, 303);
  const swapped = await sourcesOf("crate");
  assert.deepEqual(swapped.slice(-2).map((x) => [x.type, x.file]), [["Document", "menu.txt"], ["Research file", "new.md"]]);
  assert.equal(swapped.length, 20); // 18 others, the document, the new file: the old one is gone
  assert.deepEqual(await stored("crate"), swapped.slice(-2).map((x) => x.key).sort());
  await env.DB.batch([
    env.DB.prepare("UPDATE jobs SET state = 'failed' WHERE client = 'crate'"),
    env.DB.prepare("UPDATE clients SET status = 'setup' WHERE id = 'crate'"),
  ]);
  await env.MEDIA.delete(swapped.slice(-2).map((x) => x.key));
  await env.MEDIA.put("crate/intake/old", "# the last study");
  // with room for it, the new file takes the place of the last, which then goes
  await env.DB.prepare("UPDATE client_intake SET sources = ? WHERE client = 'crate'").bind(JSON.stringify([...full.slice(0, 19), { type: "Research file", file: "old.md", key: "crate/intake/old", size: 16, research: true }])).run();
  assert.equal((await post("/crate/setup", [["action", "import"], ["research", [new Blob(["# new"]), "new.md"]]])).status, 303);
  const now = await sourcesOf("crate");
  assert.equal(now.length, 20);
  assert.deepEqual(await stored("crate"), [now.at(-1).key]);
  assert.notEqual(now.at(-1).key, "crate/intake/old");
});

test("an imported study at review: the page says learning again reads the file, not the web", async () => {
  await env.DB.batch([
    env.DB.prepare("UPDATE jobs SET state = 'done' WHERE client = 'crate'"),
    env.DB.prepare("UPDATE clients SET status = 'review' WHERE id = 'crate'"),
    env.DB.prepare("INSERT INTO client_files (client, name, text, version, updated_by, updated_at) VALUES ('crate', 'industry.md', ?, 1, 1, ?), ('crate', 'industry-short.md', ?, 1, 1, ?)").bind(LONG, NOW, SHORT, NOW),
  ]);
  assert.match(await (await get("/crate/setup")).text(), /every line has a link and a date · read from your research file: Learn again and Ask for changes read it again, with no web research<\/p>/);
  assert.doesNotMatch(await (await get("/nomad/setup")).text(), /read from your research file/); // a studied client: nothing of it
});
