-- Overrides of a Line and of an Order on an unpaid Bill (#83, ADR 0009).
-- A recorded value is never rewritten: an Order keeps the price and
-- quantity it copied in `orders`, and a Line keeps what pricing works out.
-- Each Override is a row here, and the Bill uses the newest one in force.
-- Only the VenueObject reads them, so D1 has no copy (ADR 0007).
-- Append-only once merged.

CREATE TABLE order_overrides (
  -- The `OrderOverridden.v1` Event that made it. A UUIDv7, so the newest
  -- Override of an Order sorts last.
  event_id            TEXT PRIMARY KEY,
  order_id            TEXT NOT NULL REFERENCES orders (id),
  bill_id             TEXT NOT NULL REFERENCES bills (id),
  -- The price each, in whole rupiah, and the quantity in force before this
  -- Override, and the new ones.
  previous_unit_price INTEGER NOT NULL,
  previous_quantity   INTEGER NOT NULL,
  unit_price          INTEGER NOT NULL,
  quantity            INTEGER NOT NULL,
  -- Trimmed, up to 200 characters.
  reason              TEXT NOT NULL,
  overridden_by       TEXT NOT NULL,
  -- From the server clock, in UTC.
  overridden_at       TEXT NOT NULL
);
-- The Orders of a Bill read the newest Override of each Order.
CREATE INDEX order_overrides_order ON order_overrides (order_id, event_id);
-- The Bill lists every Override of its Orders.
CREATE INDEX order_overrides_bill ON order_overrides (bill_id, event_id);

CREATE TABLE line_overrides (
  -- The `LineOverridden.v1` Event that made it. A UUIDv7, so the newest
  -- Override of a Line sorts last, and an Override of the Session's times
  -- made after it, which prices table time again and drops it, sorts after
  -- it in `session_time_overrides`.
  event_id       TEXT PRIMARY KEY,
  bill_id        TEXT NOT NULL REFERENCES bills (id),
  -- Only a Session's Bill has table time.
  session_id     TEXT NOT NULL REFERENCES sessions (id),
  -- The Line: the table time of one Segment, the Package, or the Minimum
  -- charge.
  line           TEXT NOT NULL
                 CHECK (line IN ('table-time', 'package', 'minimum-charge')),
  -- The Segment of a table time Line. Null for the others.
  segment_id     TEXT REFERENCES segments (id),
  -- Whole rupiah: what pricing worked out for the Line then, the amount in
  -- force before this Override, and the new one. 0 on the Minimum charge
  -- skips it.
  recorded       INTEGER NOT NULL,
  previous       INTEGER NOT NULL,
  amount         INTEGER NOT NULL,
  -- Trimmed, up to 200 characters.
  reason         TEXT NOT NULL,
  overridden_by  TEXT NOT NULL,
  -- From the server clock, in UTC.
  overridden_at  TEXT NOT NULL,
  CHECK ((line = 'table-time') = (segment_id IS NOT NULL))
);
-- The Bill lists every Override of its Lines, oldest first.
CREATE INDEX line_overrides_bill ON line_overrides (bill_id, event_id);
