-- When the Owner deleted the Venue. Once set, the VenueObject refuses every
-- Command and read as not found, and erases its storage as soon as the
-- Venue's D1 rows are gone. Append-only once merged.

ALTER TABLE venue ADD COLUMN deleted_at TEXT;
