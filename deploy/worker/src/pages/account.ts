// The account page (the sidebar's name at the bottom, as in the Figma): who is signed in, the
// Instagram accounts of the clients they manage (Connect, Disconnect), their PCs and Connect
// this PC (src/pages/pc.ts), the admin pages and Sign out.
//
//   GET  /account
//   GET  /account/pcs          the PCs' list alone: the page asks again while one is setting up
//   POST /account/disconnect   client: forget the client's Instagram token; scheduled videos wait
//                              (publish.ts skips a client with no token) until it is connected again

import { open } from "../crypto.ts";
import { GRAPH, GraphError, request, type Fetcher } from "../graph.ts";
import { clientsOf, member } from "../members.ts";
import { iso } from "../db.ts";
import { HttpError } from "../http.ts";
import { pcCard } from "./pc.ts";
import { esc, icon, redirect, shell, type Page } from "./shell.ts";

interface Row {
  id: string;
  name: string;
  ig_username: string | null;
  ig_user_id: string | null;
  token_enc: string | null;
}

const CHECK_MS = 4000;   // one slow Graph call must not stall the page

/** Whether the stored token still reaches the Instagram account: Meta can kill it with no notice
 * (an app blocked, a grant revoked), and a stored token alone would still read as connected.
 * "dead": Meta refused it (400/401/403, code 190/200); "unknown": anything else (a timeout, a 429, a 5xx, the network). */
async function works(p: Page, r: Row, fetcher: Fetcher): Promise<{ state: "ok" | "dead" | "unknown"; why?: string }> {
  try {
    const tok = await open(r.token_enc!, p.env.TOKEN_SECRET);
    await request(fetcher, "GET", `${GRAPH}/${encodeURIComponent(r.ig_user_id ?? "me")}?${new URLSearchParams({ fields: "id", access_token: tok })}`,
      undefined, undefined, AbortSignal.timeout(CHECK_MS));
    return { state: "ok" };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    // dead: Meta refused the token itself; a 429 or any other answer says nothing about it
    const dead = e instanceof GraphError && ([400, 401, 403].includes(e.httpStatus ?? 0) || e.code === 190 || e.code === 200);
    return { state: dead ? "dead" : "unknown", why };
  }
}

export async function renderAccount(p: Page, connected: string | null = null, fetcher: Fetcher = fetch): Promise<Response> {
  const ids = await clientsOf(p.env, p.user);
  const rows = ids.length
    ? (await p.env.DB.prepare(`SELECT id, name, ig_username, ig_user_id, token_enc FROM clients WHERE id IN (${ids.map(() => "?").join(", ")}) ORDER BY name`).bind(...ids).all<Row>()).results
    : [];
  const live = await Promise.all(rows.map((r) => (r.token_enc ? works(p, r, fetcher) : null)));
  const accounts = rows.map((r, i) => {
    const c = encodeURIComponent(r.id);
    const who = r.ig_username ? `@${esc(r.ig_username)} · ` : "";
    const l = live[i];
    const state = !l ? "<i class=no>Not connected</i>"
      : l.state === "dead" ? `${who}<i class=bad title='${esc(l.why)}'>Not working: reconnect</i>`
      : l.state === "unknown" ? `${who}<i class=no title='${esc(l.why)}'>Couldn't check</i>` : `${who}<i class=ok>Connected</i>`;
    const btns = r.token_enc
      ? `<a class='btn sec small' href='/connect/${c}'>Reconnect</a><form method=post action='/account/disconnect' onsubmit="return confirm('Disconnect this account from Instagram? Scheduled videos wait until it is connected again.')"><input type=hidden name=client value='${esc(r.id)}'><button class='btn sec small'>Disconnect</button></form>`
      : `<a class='btn pri small' href='/connect/${c}'>Connect Instagram</a>`;
    return `<li><img class=av src='/static/avatar/${c}.png' alt=''><span><b>${esc(r.name)}</b><small>${state}</small></span><div class=btns>${btns}</div></li>`;
  }).join("");
  const list = accounts ? `<ul class=accts>${accounts}</ul>` : "<p>No clients yet: ask an admin to add you to one.</p>";
  const more = p.user.admin ? `<p class=hint>Another account: add a client in <a href='/admin/clients'>Clients</a>, then connect it here.</p>` : "";
  const admin = p.user.admin
    ? `<section class=card style='margin-top:20px'><h2>Admin</h2><div class=btns><a class='btn sec' href='/admin/members'>${icon("users", 16)}Members</a><a class='btn sec' href='/admin/clients'>${icon("briefcase", 16)}Clients</a></div></section>`
    : "";
  // back from Connect (connect.ts pick): say it worked, or why Meta refuses what it just gave
  const i = rows.findIndex((r) => r.id === connected && r.token_enc);
  const just = i < 0 ? null : rows[i]!;
  const banner = !just ? ""
    : live[i]?.state === "dead" ? `<div class=banner><span><b>Connected, but Instagram refuses it</b>${esc(live[i]!.why)}</span></div>`
    : `<div class='banner ok'><span><b>Connected</b>${esc(just.name)} posts to ${just.ig_username ? `@${esc(just.ig_username)}` : "Instagram"}.</span></div>`;
  const me = `${p.user.name ? `<b>${esc(p.user.name)}</b><br>` : ""}${esc(p.user.email)} · ${p.user.admin ? "Admin" : "Member"}`;
  const body = `<div class=acctpage><h1>Account</h1><p class=sub>${me}</p>${banner}
<section class=card><h2>Instagram accounts</h2>${list}${more}</section>${await pcCard(p)}${admin}
<section class=card style='margin-top:20px'><h2>This account</h2><div class=btns><form method=post action='/auth/logout'><button class='btn sec'>Sign out</button></form></div></section></div>`;
  return shell(p, "account", body, "Account");
}

/** POST /account/disconnect: the client's Instagram token, page and account forgotten, journalled. */
export async function disconnect(p: Page, form: FormData): Promise<Response> {
  const client = String(form.get("client") ?? "");
  await member(p.env, p.user, client);
  // a video going out right now needs the token to finish
  if (await p.env.DB.prepare("SELECT 1 FROM posts WHERE client = ? AND state = 'PUBLISHING'").bind(client).first()) throw new HttpError(409, "publishing", "A video is going out right now: try again in a minute");
  // journalled only when something was connected (changes() of the UPDATE before it)
  await p.env.DB.batch([
    p.env.DB.prepare("UPDATE clients SET token_enc = NULL, token_expires = NULL, page_id = NULL, ig_user_id = NULL, ig_username = NULL WHERE id = ? AND token_enc IS NOT NULL").bind(client),
    p.env.DB.prepare("INSERT INTO journal (client, ts, action, target, intent, by) SELECT ?, ?, 'meta.disconnect', NULL, '{}', ? WHERE changes() = 1").bind(client, iso(p.now), p.user.id),
  ]);
  return redirect("/account");
}
