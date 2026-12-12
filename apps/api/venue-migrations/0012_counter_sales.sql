-- Counter sales (#80, ADR 0010): a Bill with Orders and no Table or
-- Session, for food and drinks sold at the counter. It is a `bills` row
-- whose `session_id` is null, so its Orders work as a Session's do. Only the
-- VenueObject reads them, so D1 has no copy (ADR 0007). Append-only once
-- merged.

-- The Counter sale's optional label for staff, such as "Bar, Budi": trimmed,
-- up to 40 characters. Always null on a Session's Bill.
ALTER TABLE bills ADD COLUMN label TEXT;
-- Set when a Member cancels a Counter sale with no Orders, or only voided
-- ones, from the server clock in UTC, with who did it. The row and its
-- Orders stay on record. Always null on a Session's Bill.
ALTER TABLE bills ADD COLUMN cancelled_at TEXT;
ALTER TABLE bills ADD COLUMN cancelled_by TEXT;
-- The Board lists the open Counter sales, newest first, on every read. Ids
-- are UUIDv7, so they sort by when the Counter sale started. This index
-- holds only the open ones, so that read never touches a Session's Bill or
-- a closed Counter sale.
CREATE INDEX bills_open_counter_sales ON bills (id)
  WHERE session_id IS NULL AND paid_at IS NULL AND cancelled_at IS NULL;
