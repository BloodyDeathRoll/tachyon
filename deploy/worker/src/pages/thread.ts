// A task's or a video's conversation on its page (src/threads.ts): the messages, oldest first, and
// a box to write in with a file to attach. The operator (an admin) posts as the operator.
//
//   POST /<client>/thread           target, body, file, back
//   GET  /<client>/files/<id>       a message's file

import { BODY_MAX, FILE_MAX, fileOf, fileOfMessage, messages, say, targetOf, type Message } from "../threads.ts";
import { HttpError } from "../http.ts";
import { esc, icon, path, redirect, when, type Page } from "./shell.ts";
import { actorOf } from "./needs.ts";

const WHO: Record<string, string> = { member: "You", operator: "Tachyon team", system: "Tachyon" };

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
  const list = all.length ? `<ol class=tlist>${all.map((m) => line(p, m)).join("")}</ol>` : `<p class=hint>${esc(hint)}</p>`;
  return `<section class='card thread' id=thread><h2>${icon("edit", 18)}Conversation</h2>${list}`
    + `<form method=post action='${path(p.client.id)}/thread' enctype=multipart/form-data class=tform><input type=hidden name=target value='${esc(target)}'><input type=hidden name=back value='${esc(back)}'>`
    + `<textarea name=body rows=3 maxlength=${BODY_MAX} dir=auto placeholder='Write a message' aria-label='Write a message'></textarea>`
    + `<div class=trow><label class=tfile>${icon("plus", 15)}Attach<input type=file name=file accept='image/png,image/jpeg,image/webp,audio/*' hidden onchange="this.parentNode.querySelector('span').textContent=this.files[0]?.name||''"><span></span></label>`
    + `<button class='btn pri'>Send</button></div><small class=hint>Images or voice notes, up to ${FILE_MAX / 1024 / 1024} MB.</small></form></section>`;
}

/** POST /<client>/thread: a message from the member or the operator. */
export async function postThread(p: Page, form: FormData): Promise<Response> {
  const target = await targetOf(p.c, form.get("target"));   // another client's task or video: 404
  const file = await fileOf(form.get("file"));
  if (file && "error" in file) throw new HttpError(400, "file", file.error);
  await say({ ...p.c, env: p.env }, target, await actorOf(p), String(form.get("body") ?? ""), file);
  const back = String(form.get("back") ?? "");
  const home = path(p.client.id);
  return redirect(`${back === `${home}` || back.startsWith(`${home}/`) ? back : home}#thread`);   // only back into this client's pages
}

/** GET /<client>/files/<id>. */
export function threadFile(p: Page, id: string): Promise<Response> {
  return fileOfMessage({ ...p.c, env: p.env }, id);
}
