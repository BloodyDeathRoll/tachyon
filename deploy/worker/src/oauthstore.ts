// The OAuth library's store (src/oauth.ts) in D1 rather than a KV namespace: the five calls it makes
// (get, put with a TTL, delete, list by prefix with a cursor), over the oauth_kv table. D1 keeps the
// Worker on its one database, and its Free-plan writes (100,000 a day) are far above KV's 1,000.

type GetType = "text" | "json";

export function d1Kv(db: D1Database, now: () => number = Date.now): KVNamespace {
  const live = "(expires IS NULL OR expires > ?)";
  const store = {
    async get(key: string, opts?: GetType | { type?: GetType }): Promise<unknown> {
      const type = typeof opts === "string" ? opts : opts?.type ?? "text";
      const row = await db.prepare(`SELECT value FROM oauth_kv WHERE key = ? AND ${live}`).bind(key, now()).first<{ value: string }>();
      if (!row) return null;
      return type === "json" ? JSON.parse(row.value) : row.value;
    },
    async put(key: string, value: string, opts: { expirationTtl?: number; expiration?: number } = {}): Promise<void> {
      const expires = opts.expirationTtl ? now() + opts.expirationTtl * 1000 : opts.expiration ? opts.expiration * 1000 : null;
      await db.prepare("INSERT INTO oauth_kv (key, value, expires) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires = excluded.expires").bind(key, String(value), expires).run();
    },
    async delete(key: string): Promise<void> {
      await db.prepare("DELETE FROM oauth_kv WHERE key = ?").bind(key).run();
    },
    async list(opts: { prefix?: string; limit?: number; cursor?: string | null } = {}): Promise<unknown> {
      const prefix = opts.prefix ?? "";
      const limit = Math.min(Math.max(opts.limit ?? 1000, 1), 1000);
      const after = opts.cursor ?? "";
      const rows = (await db.prepare(`SELECT key, expires FROM oauth_kv WHERE substr(key, 1, ?) = ? AND key > ? AND ${live} ORDER BY key LIMIT ?`)
        .bind(prefix.length, prefix, after, now(), limit + 1).all<{ key: string; expires: number | null }>()).results;
      const page = rows.slice(0, limit);
      const more = rows.length > limit;
      return {
        keys: page.map((r) => ({ name: r.key, ...(r.expires ? { expiration: Math.floor(r.expires / 1000) } : {}) })),
        list_complete: !more,
        ...(more ? { cursor: page[page.length - 1]!.key } : {}),
        cacheStatus: null,
      };
    },
  };
  return store as unknown as KVNamespace;
}
