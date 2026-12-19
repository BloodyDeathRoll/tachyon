// The dashboard pages (docs/CLOUDFLARE-PLAN.md, "Dashboard"): src/index.ts hands a signed-in
// user over after auth; membership is checked here before anything is read. Form POSTs
// answer with a 303 back to the page, a refused one with a small HTML page and app.py's
// status code. The Graph calls (link by hand, remove) take the fetch function as a
// parameter so the tests script Meta's answers.
//
//   GET  /<client>                      the overview          src/pages/overview.ts
//   POST /<client>/week                 Prepare next week (a `plan` job)
//   GET|POST /<client>/needs/<id>       one task of "Needs you"; POST: its lines   src/pages/needs.ts
//   POST /<client>/needs/<id>/draft | suggest   the lines as typed, kept | a version that fits
//   GET  /<client>/v/<slot>             one video             src/pages/video.ts
//   GET  /<client>/v/<slot>/byhand|qa
//   POST /<client>/v/<slot>/<action>    decide | replies | ailabel | byhand | formats | remove | delete
//   GET  /<client>/calendar             week | ?view=month   src/pages/calendar.ts
//   POST /<client>/move                 slot, swap | at
//   POST /<client>/new | new/upload     a prompt | the file  src/pages/newvideo.ts
//   POST /<client>/thread, GET /<client>/files/<id>   a task's or video's conversation   src/pages/thread.ts
//   GET  /<client>/settings             src/pages/settings.ts
//   GET|POST /<client>/settings/brand   the closing card; GET .../logo its logo   src/pages/brand.ts
//   POST /<client>/muse-key             a new key for Muse, shown once on the Settings page (src/muse.ts)
//   POST /<client>/flag | schedule | sync
//   GET  /<client>/insights             src/pages/insights.ts
//   POST /<client>/audience/upload      the followers export      src/pages/audience.ts
//   GET|POST /<client>/setup            a new client: the business, the learning, the approval   src/pages/setup.ts
//                                       (a client that is not active yet has it in place of every other page)
//   GET|POST /admin/members | clients   admins only               src/pages/admin.ts
//   GET /admin/needs, POST /admin/needs/<client>/<id>   the operator's queue   src/pages/ops.ts
//   GET /account, POST /account/disconnect  the signed-in user     src/pages/account.ts
//   GET /account/pcs, GET /pc/link          the user's PCs, a new setup file src/pages/pc.ts

import { clientRow, posts, type Ctx } from "../db.ts";
import type { Fetcher } from "../graph.ts";
import { HttpError } from "../http.ts";
import { pcDown } from "../jobs.ts";
import { clientsOf, member, type UserRow } from "../members.ts";
import { disconnect, renderAccount } from "./account.ts";
import { pcList, renderLink } from "./pc.ts";
import { noClient, renderAdmin } from "./admin.ts";
import { upload as audienceUpload } from "./audience.ts";
import { metas, renderInsights } from "./insights.ts";
import { prepareWeek, renderOverview } from "./overview.ts";
import { applyTask, draftTask, helpTask, renderTask, submitTask, suggestTask } from "./needs.ts";
import { brandLogo, renderBrand, saveBrand } from "./brand.ts";
import { LOGO_MAX } from "../card.ts";
import { FILE_MAX } from "../threads.ts";
import { postThread, threadFile } from "./thread.ts";
import { opsAct, renderOps } from "./ops.ts";
import { errorPage, path, type ClientInfo, type Page } from "./shell.ts";
import { act, mixing, renderByhand, renderQa, renderVideo, trackFile } from "./video.ts";
// slice b
import { move, renderCalendar } from "./calendar.ts";
import { newKey } from "../muse.ts";
import { newPrompt, upload as newUpload } from "./newvideo.ts";
import { flag, renderSettings, schedule, sync } from "./settings.ts";
import { exportSetup, renderSetup, setupPost } from "./setup.ts";
import { redirect } from "./shell.ts";

const ID = /^[\w-]{1,64}$/;

/** The form a button sent; a POST with no body (a bare button) is an empty form. */
function formOf(req: Request): Promise<FormData> {
  return req.formData().catch(() => new FormData());
}

/** A client still being set up, asked for a page it does not have yet. */
class NotActive extends Error {
  page: Page; // no parameter property: the tests import this file with Node's type stripping
  constructor(page: Page) {
    super("not active");
    this.page = page;
  }
}

/** `gate`: a client that is not active has only its setup page (src/pages/setup.ts). */
async function pageOf(env: Page["env"], user: UserRow, client: string, now: number, gate = false): Promise<Page> {
  const c: Ctx = { env, client, by: user.id, now, ...(env.MCP ? { via: "claude" as const } : {}) };
  const info = (await clientRow(c)) as unknown as ClientInfo;
  const mine = await clientsOf(env, user);
  const nav = (await env.DB.prepare(`SELECT id, name FROM clients WHERE id IN (${mine.map(() => "?").join(", ")}) ORDER BY name`).bind(...mine).all<{ id: string; name: string }>()).results;
  const page: Page = { env, c, user, client: info, nav, now };
  if (gate && info.status !== "active") throw new NotActive(page);
  if (gate) page.pc = await pcDown(env.DB, client, now); // the client's own pages: is a PC there to make what they ask for
  return page;
}

/** The page for this request, or null when the path is not a page. */
export async function pages(req: Request, env: Page["env"], ctx: ExecutionContext, user: UserRow, url: URL, now: number, fetcher: Fetcher = fetch): Promise<Response | null> {
  // the note the last action left (shell.ts redirect): the page that shows it also clears it
  const flash = /(?:^|;\s*)flash=([a-z]+)/.exec(req.headers.get("Cookie") ?? "")?.[1];
  if (flash) env = { ...env, FLASH: flash };
  const res = await pagesOf(req, env, ctx, user, url, now, fetcher);
  if (flash && res?.status === 200 && (res.headers.get("Content-Type") ?? "").startsWith("text/html")) res.headers.append("Set-Cookie", "flash=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
  return res;
}

async function pagesOf(req: Request, env: Page["env"], ctx: ExecutionContext, user: UserRow, url: URL, now: number, fetcher: Fetcher): Promise<Response | null> {
  try {
    return await routes(req, env, ctx, user, url, now, fetcher);
  } catch (e) {
    if (!(e instanceof NotActive)) throw e;
    if (env.MCP) throw new HttpError(409, "setup", "the project is still being set up: finish its setup first"); // the MCP wants the refusal, not the setup page
    // the client's own address shows the setup; every other page of it leads there
    const home = url.pathname.replace(/\/+$/, "") === path(e.page.client.id);
    return home && req.method === "GET" ? renderSetup(e.page, url.searchParams) : redirect(path(e.page.client.id));
  }
}

async function routes(req: Request, env: Page["env"], _ctx: ExecutionContext, user: UserRow, url: URL, now: number, fetcher: Fetcher): Promise<Response | null> {
  const parts = url.pathname.replace(/\/+$/, "").split("/").slice(1);
  const [client, kind, slot, action] = parts;
  if (!client || !ID.test(client)) return null;
  // slice c: the membership gate and the page context, the error page, then the routes
  const pageFor = async (): Promise<Page> => {
    await member(env, user, client);
    return pageOf(env, user, client, now, true);
  };
  const catching = async (back: string, run: () => Promise<Response>): Promise<Response> => {
    try {
      return await run();
    } catch (e) {
      if (e instanceof HttpError && !env.MCP) return errorPage(e.status, e.detail ?? e.message, back);
      throw e;
    }
  };
  if (client === "account" && (parts.length === 1 ? req.method === "GET" : parts.length === 2 && kind === "disconnect" && req.method === "POST")) {
    return catching("/account", async () => {
      const first = (await clientsOf(env, user))[0];
      const page = first ? await pageOf(env, user, first, now) : noClient(env, user, now);
      return parts.length === 1 ? renderAccount(page, new URL(req.url).searchParams.get("connected"), fetcher) : disconnect(page, await formOf(req));
    });
  }
  if ((client === "account" && kind === "pcs" && parts.length === 2 && req.method === "GET") || (client === "pc" && kind === "link" && parts.length === 2 && req.method === "GET")) {
    return catching("/account", async () => {
      const first = (await clientsOf(env, user))[0];
      const page = first ? await pageOf(env, user, first, now) : noClient(env, user, now);
      if (client === "account") return new Response(await pcList(page), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
      return renderLink(page);
    });
  }
  if (client === "admin" && kind === "needs" && (parts.length === 2 ? req.method === "GET" : parts.length === 4 && req.method === "POST")) {
    return catching("/admin/needs", async () => {
      if (!user.admin) throw new HttpError(403, "admin", "admins only");
      const first = (await clientsOf(env, user))[0];
      const page = first ? await pageOf(env, user, first, now) : noClient(env, user, now);
      return parts.length === 2 ? renderOps(page, url.searchParams) : opsAct(page, slot!, action!, await formOf(req));
    });
  }
  if (client === "admin" && parts.length === 2 && (kind === "members" || kind === "clients")) {
    return catching("/app", async () => {
      if (!user.admin) throw new HttpError(403, "admin", "admins only");
      const first = (await clientsOf(env, user))[0];
      return renderAdmin(first ? await pageOf(env, user, first, now) : noClient(env, user, now), kind, req);
    });
  }
  if (parts.length === 3 && kind === "setup" && slot === "export" && req.method === "GET") {
    return catching(`${path(client)}/setup`, async () => {
      await member(env, user, client);
      return exportSetup(await pageOf(env, user, client, now));
    });
  }
  if (parts.length === 2 && kind === "setup" && (req.method === "GET" || req.method === "POST")) {
    return catching(`${path(client)}/setup`, async () => {
      await member(env, user, client);
      const page = await pageOf(env, user, client, now);
      return req.method === "GET" ? renderSetup(page, url.searchParams) : setupPost(page, req);
    });
  }
  if (kind === "needs" && slot !== undefined && (parts.length === 3 || (parts.length === 4 && (action === "draft" || action === "suggest" || action === "help" || action === "apply") && req.method === "POST"))) {
    return catching(`${path(client)}/needs/${slot}`, async () => {
      const page = await pageFor();
      if (action === "help") return helpTask(page, slot);
      if (action === "apply") return applyTask(page, slot, await formOf(req), await posts(page.c, null), await metas(page.c));
      if (action === "draft" || action === "suggest") {   // the page's own fetches: JSON in, a refusal as JSON out
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        try {
          return action === "draft" ? await draftTask(page, slot, body) : await suggestTask(page, slot, body, (env as { GEMINI_API_KEY?: string }).GEMINI_API_KEY, fetcher);
        } catch (e) {
          if (e instanceof HttpError) return Response.json({ error: e.message, detail: e.detail }, { status: e.status });
          throw e;
        }
      }
      if (req.method === "GET") return renderTask(page, slot, await posts(page.c, null), await metas(page.c), undefined, url.search.slice(1));
      if (req.method === "POST") return submitTask(page, slot, await formOf(req), await posts(page.c, null), await metas(page.c));
      throw new HttpError(405, "method", "not here");
    });
  }
  if ((kind === "thread" && parts.length === 2 && req.method === "POST") || (kind === "files" && parts.length === 3 && req.method === "GET")) {
    return catching(path(client), async () => {
      const page = await pageFor();
      if (kind === "files") return threadFile(page, slot!);
      const len = Number(req.headers.get("Content-Length"));   // the size is known before the body is read: formData() buffers it all
      if (!Number.isInteger(len) || len <= 0) throw new HttpError(411, "length", "the message needs a Content-Length: a browser sends one");
      if (len > FILE_MAX + 64 * 1024) throw new HttpError(413, "size", "the file is larger than 10 MB");
      return postThread(page, await formOf(req), fetcher);
    });
  }
  if (kind === "settings" && slot === "brand" && (parts.length === 3 || (parts.length === 4 && action === "logo" && req.method === "GET"))) {
    return catching(`${path(client)}/settings/brand`, async () => {
      const page = await pageFor();
      if (action === "logo") return brandLogo(page);
      if (req.method === "GET") return renderBrand(page, url.searchParams);
      if (req.method === "POST") {   // the size is known before the body is read: formData() buffers it all
        const len = Number(req.headers.get("Content-Length"));
        if (!Number.isInteger(len) || len <= 0) throw new HttpError(411, "length", "the form needs a Content-Length: a browser sends one");
        if (len > LOGO_MAX + 64 * 1024) throw new HttpError(413, "size", "the logo is larger than 2 MB");
        return saveBrand(page, await formOf(req));
      }
      throw new HttpError(405, "method", "not here");
    });
  }
  if (parts.length === 2 && kind === "insights" && req.method === "GET") return catching(path(client), () => pageFor().then(renderInsights));
  if (parts.length === 3 && kind === "audience" && slot === "upload" && req.method === "POST") return catching(path(client), () => pageFor().then((page) => audienceUpload(page, req)));
  // slice b: the calendar, a new video and settings (calendar.ts, newvideo.ts, settings.ts); a refusal goes back to its page
  const b = parts.length === 2 ? kind : parts.length === 3 && kind === "new" && slot === "upload" ? "upload" : undefined;
  const bGet = req.method === "GET" && (b === "calendar" || b === "settings");
  const bPost = req.method === "POST" && ["move", "new", "upload", "schedule", "flag", "sync", "muse-key"].includes(b ?? "");
  if (bGet || bPost) {
    const back = `${path(client)}${b === "sync" ? "" : b === "settings" || b === "schedule" || b === "flag" || b === "muse-key" ? "/settings" : "/calendar"}`;
    try {
      await member(env, user, client);
      const page = await pageOf(env, user, client, now, true);
      if (b === "calendar") return await renderCalendar(page, req, url);
      if (b === "settings") return await renderSettings(page, url.origin);
      if (b === "muse-key") return await renderSettings(page, url.origin, await newKey(page.c)); // the key is on this one page only: no redirect carries it
      if (b === "upload") return await newUpload(page, req, url.searchParams);
      if (b === "sync") return await sync(page, fetcher);
      const form = await formOf(req);
      if (b === "move") return await move(page, req, form);
      if (b === "new") return await newPrompt(page, form);
      if (b === "schedule") return await schedule(page, form);
      return await flag(page, form);
    } catch (e) {
      if (e instanceof HttpError && !env.MCP) return errorPage(e.status, e.detail ?? e.message, back);
      throw e;
    }
  }
  if (kind === "track" && parts.length === 3 && req.method === "GET") return catching(path(client), () => pageFor().then((page) => trackFile(page, slot!, req)));
  const video = kind === "v" && slot !== undefined && ID.test(slot) && parts.length <= 4;
  if (!(parts.length === 1 || (kind === "week" && parts.length === 2) || video)) return null;
  let page: Page | undefined;
  try {
    // `return await`: a promise returned from inside the try would skip the catch below
    await member(env, user, client);
    page = await pageOf(env, user, client, now, true);
    if (parts.length === 1) return req.method === "GET" ? await renderOverview(page, url.searchParams) : null;
    if (kind === "week") return req.method === "POST" ? await prepareWeek(page, await formOf(req)) : null;
    if (req.method === "GET") {
      if (action === undefined) return await renderVideo(page, slot!, url.searchParams, fetcher);
      if (action === "byhand") return await renderByhand(page, slot!, fetcher);
      if (action === "qa") return await renderQa(page, slot!);
      if (action === "mixing") return await mixing(page, slot!);
      return null;
    }
    if (req.method === "POST" && action) return await act(page, slot!, action, await formOf(req), fetcher);
    return null;
  } catch (e) {
    if (env.MCP) throw e; // src/mcp.ts turns it into the tool's answer
    // a refused action on a video says why on the video page itself (a member's page only), not on a page of its own
    if (e instanceof HttpError && page && video && req.method === "POST" && e.status < 500) {
      try {
        const r = await renderVideo(page, slot!, new URLSearchParams({ err: e.detail ?? e.message }), fetcher);
        return new Response(r.body, { status: e.status, headers: r.headers });
      } catch {
        // no video page to show it on (a slot that doesn't exist): the error page below
      }
    }
    if (e instanceof HttpError) return errorPage(e.status, e.detail ?? e.message, slot ? path(client, slot) : "/app");
    throw e;
  }
}
