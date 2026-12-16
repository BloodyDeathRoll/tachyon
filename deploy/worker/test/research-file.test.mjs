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
