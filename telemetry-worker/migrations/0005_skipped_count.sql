-- Applied 2026-12-21 to the existing zororo-telemetry database.
-- Fresh installs get this column from schema.sql, so only run this against a
-- database created before this change. SQLite has no ADD COLUMN IF NOT EXISTS,
-- so running it twice fails on the duplicate column.
--
--   npx wrangler d1 execute zororo-telemetry --remote --file=./migrations/0005_skipped_count.sql

ALTER TABLE events ADD COLUMN skipped_count INTEGER;
