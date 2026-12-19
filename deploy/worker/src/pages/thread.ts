// A task's or a video's conversation on its page (src/threads.ts): the messages, oldest first, and
// a box to write in with a file to attach. The operator (an admin) posts as the operator.
//
//   POST /<client>/thread           target, body, file, back
//   GET  /<client>/files/<id>       a message's file

import { BODY_MAX, FILE_MAX, fileOf, fileOfMessage, messages, say, targetOf, type Message } from "../threads.ts";
import type { Fetcher } from "../graph.ts";
import { HttpError } from "../http.ts";
import { esc, icon, path, redirect, when, type Page } from "./shell.ts";
import { actorOf } from "./needs.ts";
import { geminiParts, proposalsOf, understand, type Proposal } from "../understand.ts";

const WHO: Record<string, string> = { member: "You", operator: "Tachyon team", system: "Tachyon" };

/** What Tachyon understood from a member's message: the lines per video, to use or set aside. */
function proposal(p: Page, x: Proposal, back: string): string {
  const head = x.status === "applied" ? "Used." : x.status === "dismissed" ? "Set aside." : "Here is what I understood. Use it?";
  const heard = x.heard ? `<p class=theard><small>I heard</small><span dir=auto>${esc(x.heard)}</span></p>` : "";
  const vids = x.card ? x.card.shown.map((v) => `<li><b>${esc(v.label)}</b><p dir=auto>${esc(v.text)}</p></li>`).join("")
    : x.values.map((v) => `<li><b dir=auto>${esc(v.title)}</b><p dir=auto>${esc(v.text)}</p></li>`).join("");
  const act = x.status !== "pending" ? "" : `<form method=post action='${path(p.client.id)}/needs/${x.blocker_id}/apply' class=tpact>`
    + `<input type=hidden name=key value='${crypto.randomUUID()}'><input type=hidden name=proposal value='${x.id}'><input type=hidden name=back value='${esc(back)}'>`
    + `<button class='btn pri' name=do value=use>${x.card ? "Use this card" : "Use these lines"}</button><button class='btn sec' name=do value=dismiss>Not right</button></form>`;
  return `<li class='tmsg system tprop ${x.status}'><div class=tmeta><b>Tachyon</b></div><p>${head}</p>${heard}<ul class=tpvals>${vids}</ul>${act}</li>`;
}

function line(p: Page, m: Message): string {
  const who = m.author === "member" && m.by !== p.user.id ? (m.name ?? "A member") : m.author === "operator" && p.user.admin && m.by === p.user.id ? "You (team)" : WHO[m.author] ?? m.author;
  const url = `${path(p.client.id)}/files/${m.id}`;
  const file = !m.file_type ? "" : m.file_type.startsWith("image/") ? `<a href='${url}' target=_blank rel=noopener><img src='${url}' alt='${esc(m.file_name ?? "")}' loading=lazy></a>`
    : `<audio controls preload=none src='${url}'></audio><a class=lnk href='${url}' download>${esc(m.file_name ?? "file")}</a>`;
  return `<li class='tmsg ${m.author}'><div class=tmeta><b>${esc(who)}</b><small>${when(new Date(m.at).toISOString())}</small></div>${m.body ? `<p dir=auto>${esc(m.body)}</p>` : ""}${file}</li>`;
}

/** The conversation card for a target of this client's ("task:<id>" or "video:<slot>"); `back`: the page it is on. */
export async function threadCard(p: Page, target: string, back: string, hint: string): Promise<string> {
  const all = await messages(p.c, target);
  const read = await proposalsOf(p.c, all.filter((m) => m.author === "member").map((m) => m.id));
  const list = all.length ? `<ol class=tlist>${all.map((m) => line(p, m) + (read.has(m.id) ? proposal(p, read.get(m.id)!, back) : "")).join("")}</ol>` : `<p class=hint>${esc(hint)}</p>`;
  return `<section class='card thread' id=thread><h2>${icon("edit", 18)}Conversation</h2>${list}`
    + `<form method=post action='${path(p.client.id)}/thread' enctype=multipart/form-data class=tform><input type=hidden name=target value='${esc(target)}'><input type=hidden name=back value='${esc(back)}'>`
    + `<textarea name=body rows=3 maxlength=${BODY_MAX} dir=auto placeholder='Write a message' aria-label='Write a message'></textarea>`
    + `<div class=trow><label class=tfile>${icon("plus", 15)}Attach<input type=file name=file accept='image/png,image/jpeg,image/webp,audio/*' hidden onchange="this.parentNode.querySelector('span').textContent=this.files[0]?.name||''"><span></span></label>`
    + `<button class='btn pri'>Send</button></div><small class=hint>Images or voice notes, up to ${FILE_MAX / 1024 / 1024} MB.</small></form></section>`;
}

/** POST /<client>/thread: a message from the member or the operator. */
export async function postThread(p: Page, form: FormData, fetcher: Fetcher = fetch): Promise<Response> {
  const target = await targetOf(p.c, form.get("target"));   // another client's task or video: 404
  const file = await fileOf(form.get("file"));
  if (file && "error" in file) throw new HttpError(400, "file", file.error);
  const actor = await actorOf(p);
  const body = String(form.get("body") ?? "");
  const sent = await say({ ...p.c, env: p.env }, target, actor, body, file);
  // the member's own words on a spoken-lines task: read once, and offered back to confirm (src/understand.ts)
  if (actor === "member" && sent.fresh && p.env.GEMINI_API_KEY) await understand(p.c, target, sent.id, body, file, geminiParts(p.env.GEMINI_API_KEY, fetcher));
  const back = String(form.get("back") ?? "");
  const home = path(p.client.id);
  return redirect(`${back === `${home}` || back.startsWith(`${home}/`) ? back : home}#thread`);   // only back into this client's pages
}

/** GET /<client>/files/<id>. */
export function threadFile(p: Page, id: string): Promise<Response> {
  return fileOfMessage({ ...p.c, env: p.env }, id);
}
