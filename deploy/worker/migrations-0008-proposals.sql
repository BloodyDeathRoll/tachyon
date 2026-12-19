-- What Tachyon read in a member's message, waiting for them to confirm (#138, src/understand.ts).
-- schema.sql is CREATE TABLE IF NOT EXISTS: an existing D1 takes this once, before the Worker that
-- reads it is deployed:
--   npx wrangler d1 execute tachyon --remote --file migrations-0008-proposals.sql
CREATE TABLE IF NOT EXISTS proposals (         -- what Tachyon read in a member's message, waiting for them to confirm (src/understand.ts)
  id         INTEGER PRIMARY KEY,
  client     TEXT NOT NULL,
  blocker_id INTEGER NOT NULL REFERENCES blockers(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL,                  -- the member's message it was read from
  heard      TEXT,                              -- a voice note's words, as heard
  value      TEXT NOT NULL,                     -- JSON [{slot_id, title, text}], each fits its video's rules
  status     TEXT NOT NULL DEFAULT 'pending',   -- pending | applied | dismissed
  at         INTEGER NOT NULL
);
-- one reading per message
CREATE UNIQUE INDEX IF NOT EXISTS proposals_once ON proposals(client, message_id);
