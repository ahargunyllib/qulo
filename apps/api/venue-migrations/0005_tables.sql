-- The Venue's Table types and Tables (ADR 0002). Only the VenueObject reads
-- them, so D1 has no copy (ADR 0007). Removing one archives it: the row stays,
-- so past Sessions still name it, and `archived_at` hides it from the Board
-- and the pickers. A Venue created before this migration has none, and adds
-- them on its Tables page. Append-only once merged.

CREATE TABLE table_types (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  archived_at  TEXT
);

CREATE TABLE tables (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  table_type_id  TEXT NOT NULL REFERENCES table_types (id),
  -- The Board's order, first to last, among the active Tables. An archived
  -- Table keeps its last position, which nothing reads.
  position       INTEGER NOT NULL,
  created_at     TEXT NOT NULL,
  archived_at    TEXT
);
CREATE INDEX tables_active ON tables (position) WHERE archived_at IS NULL;
