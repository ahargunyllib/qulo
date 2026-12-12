-- The Venue's Bills and their Orders (#79, ADR 0002). Only the VenueObject
-- reads them, so D1 has no copy (ADR 0007). Every Session has exactly one
-- Bill, opened when it starts. A Counter sale (#80) is a Bill with no
-- Session. Orders belong to a Bill, not to a Session, so both hold them the
-- same way. Times are UTC, from the server clock. Append-only once merged.

CREATE TABLE bills (
  id          TEXT PRIMARY KEY,
  -- The Session the Bill is for. Null for a Counter sale.
  session_id  TEXT UNIQUE REFERENCES sessions (id),
  opened_at   TEXT NOT NULL,
  -- Null until checkout (#84) records it paid. A paid Bill changes only
  -- through a Correction (ADR 0009).
  paid_at     TEXT
);

-- Every Session that started before this migration gets its Bill now.
INSERT INTO bills (id, session_id, opened_at)
SELECT lower(hex(randomblob(16))), id, started_at FROM sessions;

CREATE TABLE orders (
  id            TEXT PRIMARY KEY,
  bill_id       TEXT NOT NULL REFERENCES bills (id),
  menu_item_id  TEXT NOT NULL REFERENCES menu_items (id),
  -- Copied from the Menu item when the Order is added, so editing or
  -- archiving the Menu item later never changes the Order.
  name          TEXT NOT NULL,
  -- Whole rupiah, each.
  unit_price    INTEGER NOT NULL,
  -- From 1 to 99.
  quantity      INTEGER NOT NULL,
  -- Trimmed, up to 100 characters. Null without one.
  note          TEXT,
  added_at      TEXT NOT NULL,
  added_by      TEXT NOT NULL,
  -- Set when a Member voids the Order, with why. A voided Order stays on
  -- record and isn't billed.
  voided_at     TEXT,
  voided_by     TEXT,
  void_reason   TEXT
);
-- A Bill lists its Orders in the order they were added: ids are UUIDv7.
CREATE INDEX orders_bill ON orders (bill_id, id);
