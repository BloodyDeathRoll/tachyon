-- One reading per message (#138, src/understand.ts): a D1 that took migrations-0008 before this
-- index changed needs this once, before the Worker is deployed:
--   npx wrangler d1 execute tachyon --remote --file migrations-0009-proposals-once.sql
DROP INDEX IF EXISTS proposals_of;
CREATE UNIQUE INDEX IF NOT EXISTS proposals_once ON proposals(client, message_id);
