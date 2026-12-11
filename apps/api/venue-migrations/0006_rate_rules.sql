-- Each Table type's Rate rules and Special dates (ADR 0002). Every save adds
-- a new version and never changes an older one, so a Session can be priced by
-- the version it was played under, and a change never reprices a stopped
-- Session. The current Rate rules of a Table type are its highest version.
-- Only the VenueObject reads them, so D1 has no copy (ADR 0007). A Table type
-- with no row has no Rate rules yet, and no Session can start on its Tables.
-- Append-only once merged.

CREATE TABLE rate_rules (
  table_type_id  TEXT NOT NULL REFERENCES table_types (id),
  -- From 1, one more with each save.
  version        INTEGER NOT NULL,
  -- JSON: `weekly`, the Time windows of the week, and `specialDates`, each
  -- with its id, date, name and Time windows. Times are local minutes of the
  -- day, and rates whole rupiah an hour.
  rules          TEXT NOT NULL,
  -- UTC, from the server clock: in force from then on.
  saved_at       TEXT NOT NULL,
  PRIMARY KEY (table_type_id, version)
);
