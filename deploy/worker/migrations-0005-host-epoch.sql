-- A PC's sign-in no longer dies with the dashboard's Sign out (src/index.ts auth). schema.sql is
-- CREATE TABLE IF NOT EXISTS, so an existing D1 needs this once, before the Worker that reads the
-- column is deployed:
--   npx wrangler d1 execute tachyon --remote --file migrations-0005-host-epoch.sql
ALTER TABLE users ADD COLUMN host_epoch INTEGER NOT NULL DEFAULT 0;
-- the PCs signed in until now hold a session token of the epoch it was minted in: they keep working
UPDATE users SET host_epoch = session_epoch;
-- the PC SMF (user 1) was signed out by a Sign out in the dashboard on 2026-12-10: its token is of epoch 1
UPDATE users SET host_epoch = 1 WHERE id = 1;
