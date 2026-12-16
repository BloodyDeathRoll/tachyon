// A member's PCs: the list on the Account page, and the page that approves one whose setup
// file's code ran out (src/pc.ts has the rest: the file, the code, the bundle).
//
//   GET  /pc/link?code=<c>   "Connect this PC?" for the signed-in user
//   POST /pc/link  code      Approve: the PC, which is polling, gets its token

import { HOST_GONE_MS } from "../jobs.ts";
import { approve, APPROVE_TTL_MS } from "../pc.ts";
import { ago, esc, icon, shell, type Page } from "./shell.ts";

const CODE = /^[0-9a-f]{32}$/;
const SETUP_MS = 60 * 60 * 1000; // a PC listed but not at work yet is still setting up for this long

interface HostRow {
  id: string;
  name: string;
  clients: string;
  caps: string;
  last_seen: number;
}

function list(text: string): string[] {
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The signed-in user's PCs, newest first: what each is doing, in one line. */
export async function pcList(p: Page): Promise<string> {
  const rows = (await p.env.DB.prepare("SELECT id, name, clients, caps, last_seen FROM hosts WHERE user = ? ORDER BY last_seen DESC").bind(p.user.id).all<HostRow>()).results;
  if (!rows.length) return "<p id=pcs>No PC connected yet.</p>";
  const names = new Map(p.nav.map((c) => [c.id, c.name]));
  const items = rows.map((h) => {
    const seen = ago(new Date(h.last_seen).toISOString(), p.now);
    const clients = list(h.clients).map((c) => names.get(c) ?? c);
    const quiet = p.now - h.last_seen > HOST_GONE_MS;
    const state = !list(h.caps).length
      ? p.now - h.last_seen > SETUP_MS ? `<i class=bad>Setup did not finish</i> · started ${esc(seen)}` : "<i class=no>Setting up</i> · this takes a few minutes"
      : quiet ? `<i class=bad>Not answering</i> · last seen ${esc(seen)}`
      : `<i class=ok>Ready</i>${clients.length ? ` · makes the videos of ${esc(clients.join(", "))}` : ""}`;
    return `<li><span class=av>${icon("link", 16)}</span><span><b>${esc(h.name)}</b><small>${state}</small></span></li>`;
  }).join("");
  return `<ul class=accts id=pcs>${items}</ul>`;
}

/** The Account page's card: the PCs, and the one button that connects this one. */
export async function pcCard(p: Page): Promise<string> {
  // after the click the list is asked for again every few seconds: the new PC shows up and turns Ready by itself
  const js = `<script>(()=>{const a=document.getElementById("pcget"),n=document.getElementById("pcnext");if(!a)return;a.addEventListener("click",()=>{n.hidden=false;setInterval(async()=>{try{const r=await fetch("/account/pcs",{credentials:"same-origin"});if(r.ok)document.getElementById("pcs").outerHTML=await r.text()}catch(e){}},5000)})})()</script>`;
  return `<section class=card style='margin-top:20px'><h2>PCs</h2><p class=hint>The PC that makes your videos, on your own Claude account.</p>${await pcList(p)}
<div class=btns><a class='btn pri' id=pcget href='/pc/setup.cmd' download='Tachyon-Setup.cmd'>${icon("link", 16)}Connect this PC</a></div>
<p class=hint id=pcnext hidden>Now open the file that was downloaded (Tachyon-Setup.cmd). If Windows asks whether to run it, choose Run. Then sign in to your Claude account in the window that opens.</p>
<p class=hint>Windows 10 or 11. A Linux PC: <a href='/login?pc=1'>link it with a token</a>.</p>${js}</section>`;
}

/** GET /pc/link?code=: the setup on a PC asks the signed-in user to approve it. */
export function renderLink(p: Page, code: string | null, done = false): Response {
  const ok = code !== null && CODE.test(code);
  const body = done
    ? `<div class=acctpage><h1>This PC is connected</h1><section class=card><p>Go back to the Tachyon Setup window on your PC: it carries on by itself.</p><div class=btns><a class='btn sec' href='/account'>Account</a></div></section></div>`
    : !ok
      ? `<div class=acctpage><h1>Connect a PC</h1><section class=card><p>This link is not complete. Start again from <a href='/account'>your Account page</a>: Connect this PC.</p></section></div>`
      : `<div class=acctpage><h1>Connect this PC?</h1><section class=card><p>Tachyon Setup on a PC is asking to work for <b>${esc(p.user.email)}</b>: it will make your videos, on your own Claude account.</p><p class=hint>Approve only if you started Tachyon Setup on your own PC just now.</p>
<div class=btns><form method=post action='/pc/link'><input type=hidden name=code value='${esc(code)}'><button class='btn pri'>Approve</button></form><a class='btn sec' href='/account'>Cancel</a></div></section></div>`;
  return shell(p, "account", body, "Connect a PC");
}

/** POST /pc/link: the code is good for the PC that is polling with it, once, for a few minutes. */
export async function approveLink(p: Page, form: FormData): Promise<Response> {
  await approve(p.env, p.user, String(form.get("code") ?? ""), APPROVE_TTL_MS, p.now);
  return renderLink(p, null, true);
}
