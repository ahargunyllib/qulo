-- Payments and closing a Bill (#84, ADR 0009). One Command records the
-- Payments, keeps the Lines as they were paid, and sets `bills.paid_at`,
-- which locks the Bill: from then on only a Correction (#86) adds to it.
-- Only the VenueObject reads these, so D1 has no copy (ADR 0007). Times are
-- UTC, from the server clock. Append-only once merged.

-- Who closed the Bill, set with `paid_at`. Null until then.
ALTER TABLE bills ADD COLUMN paid_by TEXT;
-- The Business day the Bill counts toward, such as `2026-12-11`, by the
-- Venue's time zone and cutoff when it closed. Null until then.
ALTER TABLE bills ADD COLUMN business_day TEXT;
-- Whole rupiah the Payments came to above the total: given back as change,
-- or left as a Tip. Null until the Bill closes.
ALTER TABLE bills ADD COLUMN change_given INTEGER;
ALTER TABLE bills ADD COLUMN tip INTEGER;

-- The Board lists the stopped Sessions whose Bill isn't paid. This index
-- holds only the unpaid Bills of Sessions, so that read never walks the
-- paid ones, however many there are.
CREATE INDEX bills_unpaid_sessions ON bills (session_id)
  WHERE session_id IS NOT NULL AND paid_at IS NULL;

-- The Lines of a paid Bill, as the Bill showed them when it closed: after
-- every Override and the discount, with their labels and amounts. A paid
-- Bill is read from these, so a later Venue setting, Rate rule or pricing
-- change never reprices it. A Correction adds new Lines; these never change.
CREATE TABLE bill_lines (
  bill_id   TEXT NOT NULL REFERENCES bills (id),
  -- The Line's place on the Bill, from 0.
  position  INTEGER NOT NULL,
  -- The Line's kind, such as `table-time`, `order` or `tax`.
  kind      TEXT NOT NULL,
  -- Whole rupiah. Negative for a discount, and for rounding that takes away.
  amount    INTEGER NOT NULL,
  -- The whole Line as JSON, as `BillLineView` encodes it.
  line      TEXT NOT NULL,
  PRIMARY KEY (bill_id, position)
);

-- Each amount received for a Bill. Qulo records it by hand and never moves
-- money.
CREATE TABLE payments (
  -- A UUIDv7, so a Bill lists its Payments in the order they were given.
  id           TEXT PRIMARY KEY,
  bill_id      TEXT NOT NULL REFERENCES bills (id),
  -- The Payment method's name, copied when it was paid, so renaming or
  -- removing the method later never changes it.
  method       TEXT NOT NULL,
  -- Whole rupiah, at least 1.
  amount       INTEGER NOT NULL,
  paid_at      TEXT NOT NULL,
  recorded_by  TEXT NOT NULL
);
CREATE INDEX payments_bill ON payments (bill_id, id);

-- The part of a Bill a customer didn't pay, under their name. Qulo keeps no
-- contact details. A Bill with a Balance owed counts as closed.
CREATE TABLE balances_owed (
  id             TEXT PRIMARY KEY,
  bill_id        TEXT NOT NULL UNIQUE REFERENCES bills (id),
  -- Trimmed, up to 80 characters.
  customer_name  TEXT NOT NULL,
  -- Trimmed, up to 200 characters. Null without one.
  note           TEXT,
  -- Whole rupiah left to pay when the Bill closed.
  amount         INTEGER NOT NULL,
  recorded_at    TEXT NOT NULL,
  recorded_by    TEXT NOT NULL
);

-- An amount of a Bill the Venue gave up, with why.
CREATE TABLE write_offs (
  id              TEXT PRIMARY KEY,
  bill_id         TEXT NOT NULL REFERENCES bills (id),
  -- Whole rupiah.
  amount          INTEGER NOT NULL,
  -- Trimmed, up to 200 characters.
  reason          TEXT NOT NULL,
  written_off_at  TEXT NOT NULL,
  written_off_by  TEXT NOT NULL
);
CREATE INDEX write_offs_bill ON write_offs (bill_id, id);
