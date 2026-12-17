// The open questions' answers are kept as they are typed (src/pages/setup.ts, the draft action and
// ANSWER_JS): Short, Long, Edit or a closed tab lose nothing, and the files get them at the next Save.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { parseShort } from "../src/pages/setup.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

const SHORT = `Nomad sells a habit, not a product.

## Ecosystem
- The money is in subscriptions.

## Open questions
- May we show the price on screen?
- Is Nomad certified organic?
`;
const LONG = `# Industry file

## 1  Ecosystem

A roaster buys green beans and sells on three channels. [1]

[1] https://nomadcoffee.example/wholesale · read 14 Nov 2026
`;
const Q1 = "May we show the price on screen?";
const Q2 = "Is Nomad certified organic?";

let mf;
let env;
before(async () => {
  ({ mf, env } = await start());
  await env.DB.batch([
    env.DB.prepare("INSERT INTO clients (id, name, status, created_at) VALUES ('nomad', 'Nomad Coffee', 'review', ?)").bind(NOW),
    env.DB.prepare("INSERT INTO clients (id, name, status, created_at) VALUES ('fresh', 'Fresh', 'setup', ?)").bind(NOW),
    env.DB.prepare("INSERT INTO memberships (user, client) VALUES (1, 'nomad')"),
    env.DB.prepare("INSERT INTO memberships (user, client) VALUES (1, 'fresh')"),
    env.DB.prepare("INSERT INTO client_files (client, name, text, version, updated_by, updated_at) VALUES ('nomad', 'industry.md', ?, 1, 3, ?)").bind(LONG, NOW),
    env.DB.prepare("INSERT INTO client_files (client, name, text, version, updated_by, updated_at) VALUES ('nomad', 'industry-short.md', ?, 1, 3, ?)").bind(SHORT, NOW),
  ]);
});
after(() => mf.dispose());

/** A page request as alice (the member); `form` is a list of [name, value], so a name repeats. */
async function call(method, path, { form } = {}) {
  const token = await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET);
  const headers = { Cookie: `s=${token}` };
  let body;
  if (form) {
    body = new URLSearchParams(form).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  const res = await mf.dispatchFetch(`http://t${path}`, { method, headers, body, redirect: "manual" });
  return { status: res.status, text: await res.text(), location: res.headers.get("Location") };
}
const draft = (pairs, path = "/nomad/setup") => call("POST", path, { form: [["action", "draft"], ...pairs.flatMap(([q, a]) => [["dq", q], ["da", a]])] });
const answers = async () => JSON.parse((await env.DB.prepare("SELECT answers FROM client_intake WHERE client = 'nomad'").first())?.answers ?? "{}");
const file = async (name) => env.DB.prepare("SELECT text, version FROM client_files WHERE client = 'nomad' AND name = ?").bind(name).first();

test("review: each answer box names its question, the page says answers save as typed, and carries the script", async () => {
  for (const path of ["/nomad/setup", "/nomad/setup?view=long", "/nomad/setup?edit=1", "/nomad/setup?view=long&edit=1"]) {
    const r = await call("GET", path);
    assert.match(r.text, /Your answers are saved as you type\. <b id=asv class=asv role=status><\/b>/, path);
    assert.match(r.text, /<input type=text form=fa name=a0 data-q='May we show the price on screen\?' /, path);
    assert.match(r.text, /<input type=text form=fa name=a1 data-q='Is Nomad certified organic\?' /, path);
    assert.match(r.text, /f\.append\('action','draft'\)/, path);
  }
  assert.match((await call("GET", "/nomad/setup?edit=1")).text, /Answers are saved as you type\. Your other changes are saved when you choose\./);
});

test("a typed answer is kept and is in the box on every view; the files are not touched", async () => {
  const r = await draft([[Q1, "  Yes, the monthly\n price only "], [Q2, ""]]);
  assert.equal(r.status, 204);
  assert.deepEqual(await answers(), { [Q1]: "Yes, the monthly price only" });
  for (const path of ["/nomad/setup", "/nomad/setup?view=long", "/nomad/setup?edit=1", "/nomad/setup?view=long&edit=1"]) {
    assert.match((await call("GET", path)).text, /name=a0 data-q='May we show the price on screen\?' dir=auto maxlength=300 value='Yes, the monthly price only'/, path);
  }
  assert.equal((await file("industry.md")).version, 1);
  assert.equal((await file("industry-short.md")).version, 1);
  // still an open question, not yet one of "Your answers"
  assert.doesNotMatch((await call("GET", "/nomad/setup")).text, /<h2>Your answers<\/h2>/);
});

test("an emptied box takes the answer back; a question the file does not ask is not taken", async () => {
  await draft([[Q1, "Yes"], [Q2, "No"], ["Not a question of this file?", "x"]]);
  assert.deepEqual(await answers(), { [Q1]: "Yes", [Q2]: "No" });
  await draft([[Q1, "Yes"], [Q2, "  "]]);
  assert.deepEqual(await answers(), { [Q1]: "Yes" });
});

test("a save with an emptied box takes a kept answer back; a filled one goes into the files", async () => {
  await draft([[Q1, "Yes"], [Q2, "No"]]);
  const r = await call("POST", "/nomad/setup", { form: [["action", "save"], ["a0", ""], ["a1", "No, not certified"]] });
  assert.equal(r.status, 303);
  assert.deepEqual(await answers(), { [Q2]: "No, not certified" });
  assert.deepEqual(parseShort((await file("industry-short.md")).text).questions, [Q1]);
  assert.match((await file("industry.md")).text, /## Answers from the operator\n\n- Is Nomad certified organic\? No, not certified\n$/);
  // answered: its box is gone, so a late draft for it changes nothing
  await draft([[Q2, "something else"]]);
  assert.deepEqual(await answers(), { [Q2]: "No, not certified" });
});

test("draft is not an action before there is a file to ask questions", async () => {
  assert.equal((await draft([[Q1, "Yes"]], "/fresh/setup")).status, 400);
});
