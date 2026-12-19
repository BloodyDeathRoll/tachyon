-- A spoken-lines draft Tachyon writes for a member before they are asked (#140, src/lines.ts
-- draftLines). schema.sql is CREATE TABLE IF NOT EXISTS, so an existing D1 needs this once, before
-- the Worker that reads the column is deployed:
--   npx wrangler d1 execute tachyon --remote --file migrations-0007-draft-made-by.sql
ALTER TABLE blocker_drafts ADD COLUMN made_by TEXT;
