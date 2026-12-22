-- Applied 2026-12-09 to the existing zororo-telemetry database.
-- Fresh installs get these columns from schema.sql, so only run this against a
-- database created before this change. SQLite has no ADD COLUMN IF NOT EXISTS,
-- so running it twice fails on the duplicate column.
--
--   npx wrangler d1 execute zororo-telemetry --remote --file=./migrations/0004_raw_errors.sql

ALTER TABLE events ADD COLUMN platform TEXT;
ALTER TABLE events ADD COLUMN err TEXT;
ALTER TABLE events DROP COLUMN err_name;
