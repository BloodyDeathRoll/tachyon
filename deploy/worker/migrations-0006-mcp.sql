-- The MCP endpoint (src/mcp.ts): its actions are marked in the journal, and its OAuth store (src/oauthstore.ts). schema.sql is
-- CREATE TABLE IF NOT EXISTS, so an existing D1 needs this once, before the Worker that writes the
-- column is deployed:
--   npx wrangler d1 execute tachyon --remote --file migrations-0006-mcp.sql
ALTER TABLE journal ADD COLUMN via TEXT;
CREATE TABLE IF NOT EXISTS oauth_kv (
  key     TEXT PRIMARY KEY,
  value   TEXT NOT NULL,
  expires INTEGER
);
