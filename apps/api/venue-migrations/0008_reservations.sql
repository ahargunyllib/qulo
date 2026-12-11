-- The Reserved flag on a Table (#62): a manual flag for staff, with an
-- optional note such as "Budi, 20:00". It has no countdown. Starting a
-- Session on the Table clears it, in the same transaction. Only the
-- VenueObject reads it, so D1 has no copy (ADR 0007). Append-only once merged.

-- When the flag was set, from the server clock in UTC. Null when the Table
-- isn't Reserved.
ALTER TABLE tables ADD COLUMN reserved_at TEXT;
-- The flag's note, up to 40 characters. Null for no note, or no flag.
ALTER TABLE tables ADD COLUMN reserved_note TEXT;
-- The Board reads the Reserved flags on every read. This covering index
-- holds only the active Reserved Tables, so that read touches their rows
-- alone, not every Table's.
CREATE INDEX tables_reserved ON tables (reserved_at, id, reserved_note)
  WHERE archived_at IS NULL AND reserved_at IS NOT NULL;
