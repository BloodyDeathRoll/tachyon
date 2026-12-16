// Whose PC makes a client's work (src/members.ts servedBy): a member's, under that member's
// Claude login. An admin manages every client, but the admin's PC takes a client's jobs only
// while the client has no members; and a PC that holds a folder it may not work on does not
// count as the client's PC on its pages (src/jobs.ts pcDown).
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mint, SESSION_TTL_MS } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
before(async () => {
  ({ mf, env } = await start());
});
after(() => mf.dispose());

const session = (id) => mint({ sub: String(id), exp: NOW + SESSION_TTL_MS, ep: 0 }, SECRET);
async function api(method, path, as, body) {
  const res = await mf.dispatchFetch(`http://t${path}`, {
    method,
    headers: { Authorization: `Bearer ${await session(as)}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}
const page = async (path, as) => (await mf.dispatchFetch(`http://t${path}`, { headers: { Cookie: `s=${await session(as)}` }, redirect: "manual" })).text();
const job = async (client, kind = "plan", slot = "2026-W60") => (await api("POST", "/api/jobs", 3, { kind, client, slot_id: slot, payload: { argv: ["spine.week", "prepare", client, slot] } })).data.id;

test("an admin's PC registers only the clients with no members; a member's PC its own", async () => {
  // root (the admin) holds both folders: rosa has a member (alice), acme has none
  const r = await api("POST", "/api/hosts", 3, { id: "pc-root", name: "Root's PC", clients: ["rosa", "acme"], caps: ["claude", "render"] });
  assert.deepEqual(r.data, { clients: ["acme"], dropped: ["rosa"] });
  const a = await api("POST", "/api/hosts", 1, { id: "pc-alice", name: "Alice's PC", clients: ["rosa", "acme"], caps: ["claude", "render"] });
  assert.deepEqual(a.data, { clients: ["rosa"], dropped: ["acme"] });
});

test("a client's jobs go to its member's PC; the admin's PC takes those of a client with no members", async () => {
  const rosa = await job("rosa");
  assert.equal((await api("GET", "/api/jobs/next?host=pc-root", 3)).status, 204);
  const got = await api("GET", "/api/jobs/next?host=pc-alice", 1);
  assert.equal(got.data.id, rosa);
  assert.equal(got.data.holder, "pc-alice");
  await api("POST", `/api/jobs/${rosa}/done`, 1, { host: "pc-alice", result: {} });
  const acme = await job("acme");
  assert.equal((await api("GET", "/api/jobs/next?host=pc-alice", 1)).status, 204);
  assert.equal((await api("GET", "/api/jobs/next?host=pc-root", 3)).data.id, acme);
  await api("POST", `/api/jobs/${acme}/done`, 3, { host: "pc-root", result: {} });
});

test("a row that still lists the folder gives the admin's PC nothing, and the pages do not count it", async () => {
  // as the row stood before the rule (the admin's PC ran the client's study): no restart is needed
  await env.DB.prepare("UPDATE hosts SET clients = '[\"rosa\",\"acme\"]' WHERE id = 'pc-root'").run();
  await env.DB.prepare("DELETE FROM hosts WHERE id = 'pc-alice'").run();
  const id = await job("rosa", "plan", "2026-W61");
  assert.equal((await api("GET", "/api/jobs/next?host=pc-root", 3)).status, 204);
  assert.match(await page("/rosa", 1), /No PC holds Rosa's files, so nothing is being made\. 1 job is waiting/);
  // the member's PC signs in: the banner goes, the job is its own
  await api("POST", "/api/hosts", 1, { id: "pc-alice", name: "Alice's PC", clients: ["rosa"], caps: ["claude", "render"] });
  assert.doesNotMatch(await page("/rosa", 1), /No PC holds|is not answering/);
  assert.equal((await api("GET", "/api/jobs/next?host=pc-alice", 1)).data.id, id);
  await api("POST", `/api/jobs/${id}/done`, 1, { host: "pc-alice", result: {} });
});

test("a client whose last member left is the admin's PC's again", async () => {
  await env.DB.prepare("DELETE FROM memberships WHERE client = 'rosa'").run();
  const id = await job("rosa", "plan", "2026-W62");
  assert.equal((await api("GET", "/api/jobs/next?host=pc-alice", 1)).status, 204); // alice is no member any more
  assert.equal((await api("GET", "/api/jobs/next?host=pc-root", 3)).data.id, id);
  await env.DB.prepare("INSERT INTO memberships (user, client) VALUES (1, 'rosa')").run();
});
