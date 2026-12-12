-- Collecting a Balance owed (#85). A Member records a Payment for it, in
-- full or in part, or writes off what is left. The paid Bill never changes:
-- each collection and Write-off adds to its history, on the Business day it
-- happens. Only the VenueObject reads these, so D1 has no copy (ADR 0007).
-- Times are UTC, from the server clock. Append-only once merged.

-- Each Payment toward a Balance owed.
CREATE TABLE balance_owed_collections (
  -- A UUIDv7 Payment id, so a Balance owed lists its collections in the
  -- order they were paid.
  id               TEXT PRIMARY KEY,
  balance_owed_id  TEXT NOT NULL REFERENCES balances_owed (id),
  -- The Payment method's name, copied when it was paid, so renaming or
  -- removing the method later never changes it.
  method           TEXT NOT NULL,
  -- Whole rupiah, at least 1, never more than was left.
  amount           INTEGER NOT NULL,
  -- The Business day it was paid, such as `2026-12-12`, by the Venue's time
  -- zone and cutoff then. Reports show it as collected that day.
  business_day     TEXT NOT NULL,
  collected_at     TEXT NOT NULL,
  collected_by     TEXT NOT NULL
);
CREATE INDEX balance_owed_collections_owed
  ON balance_owed_collections (balance_owed_id, id);

-- When the customer owed nothing more: the last of it was collected or
-- written off. Null while some is left. Every Balance owed before this
-- migration is still open, since nothing could collect it.
ALTER TABLE balances_owed ADD COLUMN settled_at TEXT;

-- The Balances owed page lists the open ones, newest first. This index
-- holds only those, so the read never walks the settled ones.
CREATE INDEX balances_owed_open ON balances_owed (recorded_at, id)
  WHERE settled_at IS NULL;

-- A Write-off of what was left of a Balance owed, after the Bill closed.
-- Null for a Write-off made when the Bill closed.
ALTER TABLE write_offs ADD COLUMN balance_owed_id TEXT
  REFERENCES balances_owed (id);
-- The Business day of a later Write-off, as for a collection. Null for a
-- Write-off made when the Bill closed: it counts on the Bill's Business day.
ALTER TABLE write_offs ADD COLUMN business_day TEXT;
CREATE UNIQUE INDEX write_offs_balance_owed ON write_offs (balance_owed_id)
  WHERE balance_owed_id IS NOT NULL;
