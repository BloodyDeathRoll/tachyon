// Who may act for which client: the routes (src/index.ts) and the pages (src/pages/) ask
// here. Every call re-reads the rows, so a removed member stops at once.

import { HttpError } from "./http.ts";

export interface UserRow {
  id: number;
  email: string;
  google_sub: string | null;
  name: string | null;
  picture: string | null;
  admin: number;
  session_epoch: number;
  host_epoch: number;
  created_at: number;
  last_seen_at: number | null;
}

/** The clients `user` manages: every client for an admin, else their memberships. */
export async function clientsOf(env: { DB: D1Database }, user: UserRow): Promise<string[]> {
  const q = user.admin
    ? env.DB.prepare("SELECT id AS client FROM clients ORDER BY id")
    : env.DB.prepare("SELECT client FROM memberships WHERE user = ? ORDER BY client").bind(user.id);
  return (await q.all<{ client: string }>()).results.map((r) => r.client);
}

export async function member(env: { DB: D1Database }, user: UserRow, client: string): Promise<void> {
  if (!(await clientsOf(env, user)).includes(client)) throw new HttpError(403, "member");
}

/** The clients whose jobs `user`'s PCs take: those the user is a member of; for an admin also
    those with no member at all. An admin manages every client, but an admin's PC does not make
    a client's study or videos once the client has its own people: they run on a member's PC,
    under that member's Claude login. */
export async function servedBy(env: { DB: D1Database }, user: UserRow): Promise<string[]> {
  const rows = (await env.DB.prepare("SELECT client, user FROM memberships").all<{ client: string; user: number }>()).results;
  const own = new Set(rows.filter((r) => r.user === user.id).map((r) => r.client));
  const staffed = new Set(rows.map((r) => r.client));
  return (await clientsOf(env, user)).filter((c) => own.has(c) || (Boolean(user.admin) && !staffed.has(c)));
}

/** `servedBy`, as SQL over a `hosts` row: whether the host's user serves the client (bind it twice). */
export const HOST_SERVES =
  "(EXISTS (SELECT 1 FROM memberships m WHERE m.user = hosts.user AND m.client = ?) OR ((SELECT u.admin FROM users u WHERE u.id = hosts.user) = 1 AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.client = ?)))";
