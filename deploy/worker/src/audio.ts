// GET /api/ig/<client>/audio[?q=<search>] -> {audio: [...]}: Instagram's song list (ig_audio),
// asked with the client's online connection, for the PC (spine/tracks.py _ig_fetch). The PC keeps
// no Instagram token to ask with: the one in its env file was refused on 2026-12-11 and a weekly
// run lost the music of every video. No query = trending. The rows go back as Instagram gave
// them; the PC parses and caches them (spine/tracks.py _ig_parse, IG_TTL).
import { open } from "./crypto.ts";
import { Graph, GraphError, type Fetcher } from "./graph.ts";
import { HttpError, json } from "./http.ts";

const QUERY_MAX = 100;

export async function igAudio(env: { DB: D1Database; TOKEN_SECRET: string }, client: string, q: string | null, fetcher: Fetcher = fetch): Promise<Response> {
  const r = await env.DB.prepare("SELECT token_enc, ig_user_id FROM clients WHERE id = ?").bind(client).first<{ token_enc: string | null; ig_user_id: string | null }>();
  if (!r?.token_enc || !r.ig_user_id) throw new HttpError(409, "connect", "Instagram is not connected: Connect it first");
  const params: Record<string, string> = { audio_type: "music", user_id: String(r.ig_user_id) };
  const query = (q ?? "").trim().slice(0, QUERY_MAX);
  if (query) params.search_query = query;
  try {
    const res = await new Graph(await open(r.token_enc, env.TOKEN_SECRET), fetcher).get("ig_audio", params);
    const rows = res.audio ?? res.data;
    return json(200, { audio: Array.isArray(rows) ? rows : [] });
  } catch (e) {
    if (e instanceof GraphError) throw new HttpError(502, "instagram", e.message); // the PC shows the reason (tracks.last_error)
    throw e;
  }
}
