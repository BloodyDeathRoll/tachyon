// The industry file, edited by the client (src/pages/setup.ts): every fact of the summary and
// every section of the long file can be changed, added and removed, before the approval and
// after it; the buttons sit at the foot of the page; a save says so on the page that follows.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { parseShort, writeShort } from "../src/pages/setup.ts";
import { mint } from "../src/session.ts";
import { NOW, SECRET, start } from "./harness.mjs";

let mf;
let env;
before(async () => {
  ({ mf, env } = await start());
  // a client at review with its two files, and alice as its member
  await env.DB.batch([
    env.DB.prepare("INSERT INTO clients (id, name, status, created_at) VALUES ('nomad', 'Nomad Coffee', 'review', ?)").bind(NOW),
    env.DB.prepare("INSERT INTO memberships (user, client) VALUES (1, 'nomad')"),
    env.DB.prepare("INSERT INTO client_files (client, name, text, version, updated_by, updated_at) VALUES ('nomad', 'industry.md', ?, 1, 3, ?)").bind(LONG, NOW),
    env.DB.prepare("INSERT INTO client_files (client, name, text, version, updated_by, updated_at) VALUES ('nomad', 'industry-short.md', ?, 1, 3, ?)").bind(SHORT, NOW),
  ]);
});
after(() => mf.dispose());

const SHORT = `Nomad sells a habit, not a product.

## Ecosystem
- The money is in subscriptions.
- Buyers compare on roast date.

## Rules
- No health claims for caffeine.

## Open questions
- May we show the price on screen?
- Is Nomad certified organic?
`;
const LONG = `# Industry file

## 1  Ecosystem

A roaster buys green beans and sells on three channels. [1]

[1] https://nomadcoffee.example/wholesale · read 14 Nov 2026

## 2  Rules

No health claims.
`;

/** A page request as alice (the member); `form` is a list of [name, value], so a name repeats. */
async function call(method, path, { form, flash } = {}) {
  const token = await mint({ sub: "1", exp: NOW + 3600_000, ep: 0 }, SECRET);
  const headers = { Cookie: `s=${token}${flash ? `; flash=${flash}` : ""}` };
  let body;
  if (form) {
    body = new URLSearchParams(form).toString();
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  const res = await mf.dispatchFetch(`http://t${path}`, { method, headers, body, redirect: "manual" });
  return { status: res.status, text: await res.text(), location: res.headers.get("Location"), cookie: res.headers.get("Set-Cookie") ?? "" };
}
const file = async (name) => env.DB.prepare("SELECT text, version FROM client_files WHERE client = 'nomad' AND name = ?").bind(name).first();
const status = async () => (await env.DB.prepare("SELECT status FROM clients WHERE id = 'nomad'").first()).status;

test("the short file is written back as it is read", () => {
  assert.equal(writeShort(parseShort(SHORT)), SHORT);
});

test("review: the buttons are at the foot; Edit turns every fact into a box", async () => {
  let r = await call("GET", "/nomad/setup");
  assert.match(r.text, /<div class=cta><span class=hint>[^<]+<\/span><a class='btn sec' href='\/nomad\/setup'>Cancel<\/a><a class='btn sec' href='\/nomad\/setup\?edit=1'>.*?Edit<\/a><button class='btn pri' form=fa name=action value=approve>Save and approve all<\/button><\/div>/);
  assert.doesNotMatch(r.text, /<textarea form=fa/);
  r = await call("GET", "/nomad/setup?edit=1");
  assert.match(r.text, /<textarea form=fa name=line [^>]*>Nomad sells a habit, not a product\.<\/textarea>/);
  assert.match(r.text, /<input type=hidden form=fa name=t0 value='Ecosystem'><ul><li><textarea form=fa name=p0 [^>]*>The money is in subscriptions\.<\/textarea><button type=button class=xb data-rm /);
  assert.match(r.text, /<textarea form=fa name=p0 [^>]*><\/textarea>/); // the empty box: a new fact
  assert.match(r.text, /<b>Anything else<\/b><\/div><input type=hidden form=fa name=t2 value='Added by the client'>/);
  assert.match(r.text, /<input type=hidden form=fa name=tiles value=3><input type=hidden form=fa name=edit value=short>/);
  assert.match(r.text, /name=a0 [^>]*placeholder='Your answer'/);
  assert.match(r.text, /<a class='btn sec' href='\/nomad\/setup'>Cancel<\/a><button class='btn sec' form=fa name=action value=save>Save, approve later<\/button><button class='btn pri' form=fa name=action value=approve>Save and approve all<\/button>/);
  assert.doesNotMatch(r.text, /Read more|Learn again/);
});

test("review: a save keeps the edits and says so; nothing is approved; the plan's file has the corrections", async () => {
  const form = [
    ["action", "save"], ["edit", "short"], ["tiles", "3"], ["line", "Nomad sells a daily habit."],
    ["t0", "Ecosystem"], ["p0", "The money is in subscriptions and in wholesale."], ["p0", ""], // one reworded, one removed
    ["t1", "Rules"], ["p1", "No health claims for caffeine."], ["p1", "  Prices are shown\r\nwith VAT. "], // one added
    ["t2", "Added by the client"], ["p2", "The founder is on camera."],
  ];
  let r = await call("POST", "/nomad/setup", { form });
  assert.equal(r.status, 303);
  assert.equal(r.location, "/nomad/setup");
  assert.match(r.cookie, /^flash=draft; Path=\/; Max-Age=60/);
  assert.equal(await status(), "review");
  const s = parseShort((await file("industry-short.md")).text);
  assert.equal(s.line, "Nomad sells a daily habit.");
  assert.deepEqual(s.tiles, [
    { title: "Ecosystem", points: ["The money is in subscriptions and in wholesale."] },
    { title: "Rules", points: ["No health claims for caffeine.", "Prices are shown with VAT."] },
    { title: "Added by the client", points: ["The founder is on camera."] },
  ]);
  assert.deepEqual(s.questions, ["May we show the price on screen?", "Is Nomad certified organic?"]);
  const long = (await file("industry.md")).text;
  assert.ok(long.startsWith(LONG.trimEnd()), "what was learned stays as it was");
  assert.match(long, /\n\n## Corrected by the client\n\nThe client read the summary[^\n]+\n\nIn one line: Nomad sells a daily habit\.\n\nEcosystem:\n- The money is in subscriptions and in wholesale\.\n\nRules:\n- No health claims for caffeine\.\n- Prices are shown with VAT\.\n\nAdded by the client:\n- The founder is on camera\.\n\nRemoved or reworded by the client \(do not use\):\n- The money is in subscriptions\.\n- Buyers compare on roast date\.\n$/);
  // the page that follows says it, once
  r = await call("GET", "/nomad/setup", { flash: "draft" });
  assert.match(r.text, /<div class='banner ok' role=status><span><b>Saved<\/b>Your changes are kept\. Nothing is approved yet/);
  assert.match(r.cookie, /^flash=; Path=\/; Max-Age=0/);
  assert.match(r.text, /<li>Prices are shown with VAT\.<\/li>/);
  assert.doesNotMatch((await call("GET", "/nomad/setup")).text, /banner ok/);
  // the same form again: nothing changed, no new version
  const v = (await file("industry.md")).version;
  r = await call("POST", "/nomad/setup", { form });
  assert.match(r.cookie, /^flash=same;/);
  assert.equal((await file("industry.md")).version, v);
});

test("save and approve all: active, and the next page says the data was updated", async () => {
  let r = await call("POST", "/nomad/setup", { form: [["action", "approve"], ["a0", "Yes, the monthly price"], ["a1", ""]] });
  assert.equal(r.location, "/nomad");
  assert.match(r.cookie, /^flash=approved;/);
  assert.equal(await status(), "active");
  const long = (await file("industry.md")).text;
  assert.match(long, /- Buyers compare on roast date\.\n\n## Answers from the operator\n\n- May we show the price on screen\? Yes, the monthly price\n$/);
  assert.deepEqual(parseShort((await file("industry-short.md")).text).questions, ["Is Nomad certified organic?"]);
  r = await call("GET", "/nomad", { flash: "approved" });
  assert.equal(r.status, 200);
  assert.match(r.text, /<div class='banner ok' role=status><span><b>Saved and approved<\/b>Your data was updated\. You can view it under Settings\.<\/span><a class='btn sec small' href='\/nomad\/settings'>Open Settings<\/a><\/div>/);
  assert.match(r.cookie, /^flash=; Path=\/; Max-Age=0/);
});

test("active: the file stays editable: facts, answers, the open question", async () => {
  let r = await call("GET", "/nomad/setup");
  assert.match(r.text, /<div class=cta><span class=hint>[^<]+<\/span><a class='btn sec' href='\/nomad\/setup\?edit=1'>.*?Edit<\/a><\/div>/);
  assert.match(r.text, /<h2>Your answers<\/h2><ul class=qa><li><span>May we show the price on screen\?<\/span><b dir=auto>Yes, the monthly price<\/b><\/li>/);
  assert.match(r.text, /<h2>One thing Tachyon could not find<\/h2><p class=hint>Marked as assumed in the file\. Choose Edit to answer\.<\/p>/);
  r = await call("GET", "/nomad/setup?edit=1");
  assert.match(r.text, /<input type=hidden form=fa name=eq value='May we show the price on screen\?'><input type=text form=fa name=ea [^>]*value='Yes, the monthly price'>/);
  assert.match(r.text, /<a class='btn sec' href='\/nomad\/setup'>Cancel<\/a><button class='btn pri' form=fa name=action value=save>Save<\/button>/);
  assert.doesNotMatch(r.text, /approve/);
  // a fact removed, the answer changed, the open question answered
  r = await call("POST", "/nomad/setup", {
    form: [
      ["action", "save"], ["edit", "short"], ["tiles", "3"], ["line", "Nomad sells a daily habit."],
      ["t0", "Ecosystem"], ["p0", "The money is in subscriptions and in wholesale."],
      ["t1", "Rules"], ["p1", "No health claims for caffeine."],
      ["t2", "Added by the client"], ["p2", "The founder is on camera."],
      ["eq", "May we show the price on screen?"], ["ea", "Only in the caption"], ["a0", "Yes, since 2024"],
    ],
  });
  assert.match(r.cookie, /^flash=saved;/);
  assert.equal(await status(), "active");
  let long = (await file("industry.md")).text;
  assert.match(long, /do not use\):\n- The money is in subscriptions\.\n- Buyers compare on roast date\.\n- Prices are shown with VAT\.\n\n## Answers from the operator\n\n- May we show the price on screen\? Only in the caption\n- Is Nomad certified organic\? Yes, since 2024\n$/);
  assert.equal((long.match(/## Corrected by the client/g) ?? []).length, 1);
  assert.deepEqual(parseShort((await file("industry-short.md")).text).questions, []);
  assert.match((await call("GET", "/nomad/setup", { flash: "saved" })).text, /<b>Saved<\/b>Your data was updated\. You can view it under Settings\./);
  // an answer emptied: taken back, its question is open again
  r = await call("POST", "/nomad/setup", { form: [["action", "save"], ["eq", "Is Nomad certified organic?"], ["ea", " "], ["eq", "May we show the price on screen?"], ["ea", "Only in the caption"]] });
  assert.match(r.cookie, /^flash=saved;/);
  long = (await file("industry.md")).text;
  assert.match(long, /## Answers from the operator\n\n- May we show the price on screen\? Only in the caption\n$/);
  assert.deepEqual(parseShort((await file("industry-short.md")).text).questions, ["Is Nomad certified organic?"]);
  assert.equal((await call("POST", "/nomad/setup", { form: [["action", "approve"]] })).status, 400); // nothing to approve any more
});

test("the long file: each section is a box; one changed, one removed, one added", async () => {
  let r = await call("GET", "/nomad/setup?view=long");
  assert.match(r.text, /<a class='btn sec' href='\/nomad\/setup\?view=long&edit=1'>.*?Edit<\/a>/);
  r = await call("GET", "/nomad/setup?view=long&edit=1");
  assert.match(r.text, /<form id=fa method=post action='\/nomad\/setup\?view=long'><\/form>/);
  assert.match(r.text, /<input type=text form=fa name=lt0 maxlength=120 value='1 {2}Ecosystem'[^>]*><textarea form=fa name=lb0 [^>]*>A roaster buys green beans/);
  assert.match(r.text, /<input type=hidden form=fa name=secs value=3><input type=hidden form=fa name=edit value=long>/); // the two learned sections and the new one
  assert.doesNotMatch(r.text, /value='Corrected by the client'|value='Answers from the operator'/); // written by the page, never by hand
  r = await call("POST", "/nomad/setup?view=long", {
    form: [
      ["action", "save"], ["edit", "long"], ["secs", "3"],
      ["lt0", "1  Ecosystem"], ["lb0", "A roaster sells on two channels. [1]\r\n\r\n[1] https://nomadcoffee.example/wholesale · read 14 Nov 2026"],
      ["lt1", "2  Rules"], ["lb1", ""],
      ["lt2", "3  Season"], ["lb2", "- October: the new harvest."],
    ],
  });
  assert.equal(r.location, "/nomad/setup?view=long");
  assert.match(r.cookie, /^flash=saved;/);
  const long = (await file("industry.md")).text;
  assert.ok(long.startsWith("# Industry file\n\n## 1  Ecosystem\n\nA roaster sells on two channels. [1]\n\n[1] https://nomadcoffee.example/wholesale · read 14 Nov 2026\n\n## 3  Season\n\n- October: the new harvest.\n\n## Corrected by the client\n\n"));
  assert.doesNotMatch(long, /## 2 {2}Rules/);
  assert.match(long, /## Answers from the operator\n\n- May we show the price on screen\? Only in the caption\n$/);
  assert.equal((await call("POST", "/nomad/setup", { form: [["action", "save"], ["edit", "long"], ["secs", "1"], ["lt0", "x"], ["lb0", ""]] })).status, 400); // a file with no section
});

test("only a member edits", async () => {
  const token = await mint({ sub: "2", exp: NOW + 3600_000, ep: 0 }, SECRET); // bob
  const res = await mf.dispatchFetch("http://t/nomad/setup?edit=1", { headers: { Cookie: `s=${token}` }, redirect: "manual" });
  assert.equal(res.status, 403);
});

/** `call`, as root (the admin). */
async function asAdmin(method, path, opts = {}) {
  const token = await mint({ sub: "3", exp: NOW + 3600_000, ep: 0 }, SECRET);
  const res = await mf.dispatchFetch(`http://t${path}`, { method, headers: { Cookie: `s=${token}${opts.flash ? `; flash=${opts.flash}` : ""}` }, redirect: "manual" });
  return { status: res.status, text: await res.text(), cookie: res.headers.get("Set-Cookie") ?? "" };
}

test("the note: only one of the page's own; an admin's approval shows it on the clients page, once", async () => {
  let r = await call("GET", "/nomad/setup", { flash: "constructor" });
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.text, /role=status|undefined/);
  r = await asAdmin("GET", "/admin/clients?active=nomad", { flash: "approved" });
  assert.equal(r.status, 200);
  // the Settings it names are the approved client's, not those of the client the admin's page stands on
  assert.match(r.text, /<div class='banner ok' role=status><span><b>Saved and approved<\/b>Your data was updated\. You can view it under Settings\.<\/span><a class='btn sec small' href='\/nomad\/settings'>Open Settings<\/a><\/div>/);
  assert.match(r.cookie, /flash=; Path=\/; Max-Age=0/);
  r = await asAdmin("GET", "/admin/clients", { flash: "approved" });
  assert.match(r.text, /You can view it under Settings\.<\/span><\/div>/); // no client named: no link to guess
});

test("a fact keeps its own first character: only a list or heading marker in front is taken off", async () => {
  const r = await call("POST", "/nomad/setup", {
    form: [["action", "save"], ["edit", "short"], ["tiles", "1"], ["line", "## Nomad sells a habit."], ["t0", "Numbers"], ["p0", "-5% churn in a year"], ["p0", "- - A list marker, twice"], ["p0", "#roastdate is the tag"], ["p0", "*starred* word"]],
  });
  assert.match(r.cookie, /^flash=saved;/);
  const s = parseShort((await file("industry-short.md")).text);
  assert.equal(s.line, "Nomad sells a habit.");
  assert.deepEqual(s.tiles, [{ title: "Numbers", points: ["-5% churn in a year", "A list marker, twice", "#roastdate is the tag", "*starred* word"] }]);
});

test("the long file: sent back as it is, nothing is saved; a heading named as one of the page's own sections stays the client's text", async () => {
  const before = await file("industry.md");
  const same = [["action", "save"], ["edit", "long"], ["secs", "2"], ["lt0", "1  Ecosystem"], ["lb0", "A roaster sells on two channels. [1]\r\n\r\n[1] https://nomadcoffee.example/wholesale · read 14 Nov 2026"], ["lt1", "3  Season"], ["lb1", "- October: the new harvest."]];
  let r = await call("POST", "/nomad/setup?view=long", { form: same });
  assert.match(r.cookie, /^flash=same;/);
  assert.deepEqual(await file("industry.md"), before);
  // the same sections over a file with other spacing: still nothing to save
  await env.DB.prepare("UPDATE client_files SET text = replace(text, '## 3  Season\n\n', '\n## 3  Season\n') WHERE client = 'nomad' AND name = 'industry.md'").run();
  const loose = await file("industry.md");
  assert.notEqual(loose.text, before.text);
  r = await call("POST", "/nomad/setup?view=long", { form: same });
  assert.match(r.cookie, /^flash=same;/);
  assert.deepEqual(await file("industry.md"), loose);
  // a body with the two headings this page writes: kept, one level down, and still there after the next save
  const form = same.map(([k, v]) => (k === "lb1" ? [k, `${v}\r\n\r\n## Answers from the operator\r\n\r\n- mine\r\n\r\n## Corrected by the client  \r\n\r\nalso mine\r\n\r\n## 4  Prices\r\n\r\nA bag is 60.`] : [k, v]));
  r = await call("POST", "/nomad/setup?view=long", { form });
  assert.match(r.cookie, /^flash=saved;/);
  let long = (await file("industry.md")).text;
  assert.match(long, /- October: the new harvest\.\n\n### Answers from the operator\n\n- mine\n\n### Corrected by the client {2}\n\nalso mine\n\n## 4 {2}Prices\n\nA bag is 60\.\n\n## Corrected by the client\n\n/);
  r = await call("GET", "/nomad/setup?view=long&edit=1");
  assert.match(r.text, /name=lt2 maxlength=120 value='4 {2}Prices'/); // a `## ` line of the client's own is a section from then on
  assert.match(r.text, /<input type=hidden form=fa name=secs value=4>/);
  r = await call("POST", "/nomad/setup", { form: [["action", "save"], ["edit", "short"], ["tiles", "1"], ["line", "Nomad sells a habit."], ["t0", "Numbers"], ["p0", "One fact"]] });
  long = (await file("industry.md")).text;
  assert.match(long, /### Answers from the operator\n\n- mine\n\n### Corrected by the client {2}\n\nalso mine/);
  // a section named as one of the two is refused
  r = await call("POST", "/nomad/setup?view=long", { form: [["action", "save"], ["edit", "long"], ["secs", "1"], ["lt0", "Answers from the operator"], ["lb0", "x"]] });
  assert.equal(r.status, 400);
  assert.match(r.text, /is a section Tachyon writes/);
});
