-- Which Event last wrote each membership row and the Venue's Owner, so a
-- repeated or late write of an older Event never undoes a newer one
-- (ADR 0007). Event ids are UUIDv7, so they sort by time. Rows written
-- before this migration have ''.
--
-- A removed Member keeps their row, with `removed_at` set, so a late older
-- Event can't bring them back. Every read of a Member skips those rows.

ALTER TABLE memberships ADD COLUMN saved_by TEXT NOT NULL DEFAULT '';
ALTER TABLE memberships ADD COLUMN removed_at TEXT;
ALTER TABLE venues ADD COLUMN owner_saved_by TEXT NOT NULL DEFAULT '';
