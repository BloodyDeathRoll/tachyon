-- The bio link's taps (GET /l/<client>, src/index.ts). Run once on the existing D1, before the
-- Worker that writes the table is deployed:
--   npx wrangler d1 execute tachyon --remote --file migrations-0005-link-taps.sql
CREATE TABLE IF NOT EXISTS link_taps (
  client TEXT NOT NULL,
  at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS link_taps_client_at ON link_taps (client, at);
