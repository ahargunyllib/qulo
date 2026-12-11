-- The Venue's Packages (ADR 0002). Only the VenueObject reads them, so D1 has
-- no copy (ADR 0007). A Package session copies a Package's terms when it
-- starts, so editing or archiving one never changes a Session. Archiving keeps
-- the row, with `archived_at` set, and hides it from new Sessions. A Venue
-- starts with none. Append-only once merged.

CREATE TABLE packages (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  table_type_id  TEXT NOT NULL REFERENCES table_types (id),
  -- Prepaid play time, in minutes.
  minutes        INTEGER NOT NULL,
  -- Whole rupiah.
  price          INTEGER NOT NULL,
  -- Whole rupiah an hour, for time after the Package when the Venue prices it
  -- at the Package's own hourly rate.
  hourly_rate    INTEGER NOT NULL,
  created_at     TEXT NOT NULL,
  archived_at    TEXT
);
CREATE INDEX packages_active ON packages (table_type_id) WHERE archived_at IS NULL;
