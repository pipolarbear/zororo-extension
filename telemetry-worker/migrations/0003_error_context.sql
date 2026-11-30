-- Applied 2026-11-29 to the existing zororo-telemetry database.
-- Fresh installs get these columns from schema.sql, so only run this against a
-- database created before this change. SQLite has no ADD COLUMN IF NOT EXISTS,
-- so running it twice fails on the duplicate column.
--
--   npx wrangler d1 execute zororo-telemetry --remote --file=./migrations/0003_error_context.sql

ALTER TABLE events ADD COLUMN api TEXT;
ALTER TABLE events ADD COLUMN http_status INTEGER;
ALTER TABLE events ADD COLUMN err_name TEXT;
