-- Corrections of a paid Bill (#86, ADR 0009). A paid Bill is never edited:
-- a Member with `correct-bills` adds a refund, an extra Payment, a change
-- of Payment method or a price fix, with a reason. The Bill's `bill_lines`,
-- `payments` and `bills` row never change. Only the VenueObject reads
-- these, so D1 has no copy (ADR 0007). Times are UTC, from the server
-- clock. Append-only once merged.

CREATE TABLE corrections (
  -- A UUIDv7, so a Bill lists its Corrections in the order they were made.
  id               TEXT PRIMARY KEY,
  bill_id          TEXT NOT NULL REFERENCES bills (id),
  -- `refund`, `extra-payment`, `payment-method` or `price-fix`.
  kind             TEXT NOT NULL,
  -- The Payment method's name, copied when the Correction was made: what a
  -- refund went back by, what an extra Payment was paid with, or the new
  -- method of a Payment. Null for a price fix.
  method           TEXT,
  -- The method a Payment had before a change of Payment method. Null for
  -- the other kinds.
  previous_method  TEXT,
  -- The Payment an extra Payment made, or the one a change of Payment
  -- method moves: a Payment at checkout, a collection of the Balance owed,
  -- or an earlier extra Payment. Null for a refund and a price fix.
  payment_id       TEXT,
  -- Whole rupiah. A price fix is negative when it takes off. Every other
  -- kind is at least 1.
  amount           INTEGER NOT NULL,
  -- Trimmed, up to 200 characters.
  reason           TEXT NOT NULL,
  -- The Business day it counts toward in reports, such as `2026-12-12`, as
  -- the "Corrections count toward" Venue setting said when it was made.
  business_day     TEXT NOT NULL,
  corrected_at     TEXT NOT NULL,
  corrected_by     TEXT NOT NULL
);
CREATE INDEX corrections_bill ON corrections (bill_id, id);

-- The Paid Bills page lists the Bills that closed on one Business day,
-- newest first. This index holds only the paid ones.
CREATE INDEX bills_paid_by_day ON bills (business_day, paid_at)
  WHERE paid_at IS NOT NULL;
