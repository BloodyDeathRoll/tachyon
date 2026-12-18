// OAuth 2.1 for the MCP endpoint (docs/MCP-SPEC.md §2), through @cloudflare/workers-oauth-provider:
// the library is the authorization server (discovery, Dynamic Client Registration, PKCE, tokens,
// refresh, revocation; its store is D1, src/oauthstore.ts) and guards /mcp. The sign-in step is
// Tachyon's own: /oauth/authorize needs the browser's session (else the sign-in page, then back),
// then a consent page. The grant carries the user's id and session epoch, so Sign out (epoch + 1)
// also ends Claude's access.

import type { OAuthHelpers, OAuthProvider } from "@cloudflare/workers-oauth-provider";

// loaded on first use: the library imports "cloudflare:workers", which Node (the tests that import
// src/index.ts's helpers directly) cannot load
const lib = () => import("@cloudflare/workers-oauth-provider");
import type { UserRow } from "./members.ts";
import { CSS, esc, icon } from "./pages/shell.ts";

export const MCP_PATH = "/mcp";
export const AUTHORIZE_PATH = "/oauth/authorize";
const SCOPE = "tachyon"; // one scope: everything the user can do on the web app (docs/MCP-SPEC.md, the decision)

export interface Props {
  uid: number;
  ep: number; // users.session_epoch when it was granted
}

interface OAuthEnv {
  DB: D1Database;
  OAUTH_KV?: KVNamespace;
  OAUTH_PROVIDER?: OAuthHelpers;
  PUBLIC_ORIGIN?: string;
}

const providers = new Map<string, OAuthProvider<OAuthEnv>>();

/** The provider for this deploy's public origin (the `resource` must be its exact https URL). */
export async function provider(
  origin: string,
  app: { fetch(req: Request, env: never, ctx: ExecutionContext): Promise<Response> },
  api: (req: Request, env: never, ctx: ExecutionContext & { props: Props }, user: UserRow) => Promise<Response>,
): Promise<OAuthProvider<OAuthEnv>> {
  let p = providers.get(origin);
  if (!p) {
    const { OAuthProvider, OAuthError } = await lib();
    p = new OAuthProvider<OAuthEnv>({
      apiRoute: MCP_PATH,
      apiHandler: {
        async fetch(req: Request, env: OAuthEnv, ctx: ExecutionContext) {
          const props = (ctx as unknown as { props: Props }).props;
          const user = props && Number.isInteger(props.uid) ? await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(props.uid).first<UserRow>() : null;
          // signed out since (or removed): the token no longer counts, and the client signs in again
          if (!user || user.session_epoch !== props.ep) {
            return new Response(JSON.stringify({ error: "invalid_token", error_description: "signed out of Tachyon: connect again" }), {
              status: 401,
              headers: {
                "Content-Type": "application/json",
                "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource${MCP_PATH}"`,
              },
            });
          }
          return api(req, env as never, ctx as ExecutionContext & { props: Props }, user);
        },
      },
      defaultHandler: { fetch: (req: Request, env: OAuthEnv, ctx: ExecutionContext) => app.fetch(req, env as never, ctx) },
      authorizeEndpoint: AUTHORIZE_PATH,
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: [SCOPE, "offline_access"],
      requiredScopes: [SCOPE],
      resourceMetadata: { resource: `${origin}${MCP_PATH}`, authorization_servers: [origin], resource_name: "Tachyon" },
      accessTokenTTL: 3600,
      refreshTokenTTL: 90 * 24 * 3600,
      refreshTokenIdleTTL: 30 * 24 * 3600,
      // a refresh after Sign out (the epoch moved on) is refused, and the grant with it: Claude asks to connect again
      async tokenExchangeCallback({ grantType, props, env }) {
        if (grantType !== "refresh_token") return;
        const p = props as Props;
        const row = await env.DB.prepare("SELECT session_epoch FROM users WHERE id = ?").bind(p?.uid ?? -1).first<{ session_epoch: number }>();
        if (!row || row.session_epoch !== p.ep) throw new OAuthError("invalid_grant", { description: "signed out of Tachyon: connect again" });
      },
    });
    providers.set(origin, p);
  }
  return p;
}

const CONSENT_CSP = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; font-src 'self'; frame-ancestors 'none'";

function card(title: string, body: string, status = 200, headers?: Headers): Response {
  const h = headers ?? new Headers();
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set("Cache-Control", "no-store");
  h.set("Content-Security-Policy", CONSENT_CSP);
  const html = `<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'><title>${esc(title)}</title><link rel=icon href='/static/icon.svg'><style>${CSS}
.oa{max-width:30rem;margin:4rem auto;padding:0 16px}.oa .bar{background:#111;border-radius:16px;padding:16px 20px;margin-bottom:16px;line-height:0}.oa .bar img{height:28px;width:auto}.oa h2{margin-top:0}.oa .who{color:var(--mute,#6b6b6b);font-size:14px}</style>
<main class=oa><div class=bar><img src='/static/logo.svg' alt='Tachyon'></div><section class=card>${body}</section></main></html>`;
  return new Response(html, { status, headers: h });
}

/** GET|POST /oauth/authorize for a signed-in user: the consent page, then back to the client. */
export async function authorize(req: Request, env: OAuthEnv, user: UserRow): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const { AuthorizationError, CimdFetchError } = await lib();
  if (!oauth) throw new Error("OAUTH_PROVIDER missing: /oauth/authorize outside the provider");
  try {
    if (req.method === "POST") {
      const form = await req.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(req, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const scope = [SCOPE, ...(form.get("offline") ? ["offline_access"] : [])];
      const approved = await oauth.approveConsent(req, handle, { scope });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: String(user.id),
        metadata: { email: user.email },
        scope,
        props: { uid: user.id, ep: user.session_epoch } satisfies Props,
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
    if (req.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
    const request = await oauth.parseAuthRequest(req);
    const d = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    const from = d.clientDomain ? `Published by <b>${esc(d.clientDomain)}</b>.` : "This app named itself: its name is not verified.";
    const local = d.redirectIsLoopback ? "<p><b>This sends access to an app on your computer.</b> Allow it only if you just started connecting from it.</p>" : "";
    const offline = request.scope.includes("offline_access") ? "<input type=hidden name=offline value=1>" : "";
    const body = `<h2>Allow ${esc(d.clientName)} to use Tachyon as you?</h2>
<p class=who>Signed in as ${esc(user.email)}</p>
<p>It will be able to do everything you can do on Tachyon, in every project you are a member of: approve, edit, schedule, publish and delete videos, prepare weeks, and change settings. Each action it takes is logged as done via Claude.</p>
<p>${from} Access goes to <b>${esc(d.redirectHost)}</b>.</p>${local}
<form method=post><input type=hidden name=handle value='${esc(consent.handle)}'>${offline}<div class=btns><button class='btn pri' name=decision value=approve>${icon("check")}Allow</button><button class='btn sec' name=decision value=deny>${icon("x", 16)}Deny</button></div></form>
<p class=hint>Signing out of Tachyon ends this access.</p>`;
    return card("Connect to Tachyon", body, 200, consent.headers);
  } catch (e) {
    if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
    if (e instanceof AuthorizationError || e instanceof CimdFetchError) {
      const msg = e instanceof AuthorizationError ? e.description ?? e.code : "This app could not be verified.";
      return card("Not connected", `<h2>Not connected</h2><p>${esc(String(msg))}</p><p class=hint>Start connecting again from the app.</p>`, 400);
    }
    throw e;
  }
}
