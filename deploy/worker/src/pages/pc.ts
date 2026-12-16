// A member's PCs: the list on the Account page, and the page a setup file opens when its code
// ran out (src/pc.ts has the rest: the file, the code, the bundle).
//
//   GET  /pc/link   "This setup file can no longer be used": a new one to download

import { HOST_GONE_MS } from "../jobs.ts";
import { ago, esc, icon, shell, type Page } from "./shell.ts";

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

/** GET /pc/link: where a setup file sends its user when its code ran out or was used. The page
    approves nothing: a new file, downloaded by the signed-in user, is the only way in. */
export function renderLink(p: Page): Response {
  const body = `<div class=acctpage><h1>Get a new setup file</h1><section class=card><p>The setup file you opened can no longer be used: it works once, within an hour of its download.</p><p class=hint>Download a new one and open it. It connects this PC to <b>${esc(p.user.email)}</b>.</p>
<div class=btns><a class='btn pri' href='/pc/setup.cmd' download='Tachyon-Setup.cmd'>${icon("link", 16)}Download the setup file</a><a class='btn sec' href='/account'>Account</a></div></section></div>`;
  return shell(p, "account", body, "Connect a PC");
}
