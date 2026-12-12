-- The read models the `reports` Handler builds from Events (#102, ADR
-- 0003), per Venue and Business day. Money is whole rupiah. Append-only
-- once merged.
--
-- Two shapes, both safe to repeat. The sums per Business day only add,
-- in the same D1 batch as the Event's `handled_events` row, so an Event
-- seen twice is skipped before it adds again, and adding commutes, so the
-- order Events arrive in doesn't matter. The rest are rows keyed by an id
-- from the Event, so a repeat changes nothing.

-- Revenue per Business day, from `BillPaid.v1` on the day the Bill
-- closed, and what was collected or written off of Balances owed on the
-- day it happened. A range of days reads one row a day.
CREATE TABLE report_daily_revenue (
  venue_id              TEXT NOT NULL,
  business_day          TEXT NOT NULL,
  -- The Bills that closed: Sessions' and Counter sales'.
  bills                 INTEGER NOT NULL,
  -- Sales after the discount: table time with the Package and Minimum
  -- charge, and food and drinks.
  table_time            INTEGER NOT NULL,
  food_and_drinks       INTEGER NOT NULL,
  discount              INTEGER NOT NULL,
  service_charge        INTEGER NOT NULL,
  -- Every tax, and the part of it already inside prices (P10).
  tax                   INTEGER NOT NULL,
  included_tax          INTEGER NOT NULL,
  -- Total rounding, which may take away.
  rounding              INTEGER NOT NULL,
  total                 INTEGER NOT NULL,
  -- Apart from sales.
  tips                  INTEGER NOT NULL,
  owed_at_close         INTEGER NOT NULL,
  written_off_at_close  INTEGER NOT NULL,
  collected             INTEGER NOT NULL,
  written_off_later     INTEGER NOT NULL,
  PRIMARY KEY (venue_id, business_day)
) WITHOUT ROWID;

-- What paid Bills sold of each Menu item per Business day: billed Orders
-- only, at their price in force, before the Bill's discount. The name is
-- the one the newest Event carried.
CREATE TABLE report_item_sales (
  venue_id      TEXT NOT NULL,
  business_day  TEXT NOT NULL,
  menu_item_id  TEXT NOT NULL,
  name          TEXT NOT NULL,
  -- The id of the Event the name came from. A newer one renames.
  named_by      TEXT NOT NULL,
  quantity      INTEGER NOT NULL,
  amount        INTEGER NOT NULL,
  PRIMARY KEY (venue_id, business_day, menu_item_id)
) WITHOUT ROWID;

-- Each Correction, from `BillCorrected.v1`, on the Business day it counts
-- toward. The report sums them apart from sales and lists the Bills they
-- corrected.
CREATE TABLE report_corrections (
  venue_id           TEXT NOT NULL,
  correction_id      TEXT NOT NULL,
  business_day       TEXT NOT NULL,
  bill_id            TEXT NOT NULL,
  -- The Business day the Bill closed on.
  bill_business_day  TEXT NOT NULL,
  -- refund, extra-payment, payment-method or price-fix.
  kind               TEXT NOT NULL,
  -- What moved: signed for a price fix, the whole Payment for a change of
  -- Payment method.
  amount             INTEGER NOT NULL,
  method             TEXT,
  previous_method    TEXT,
  -- What the Bill comes to after it.
  total              INTEGER NOT NULL,
  occurred_at        TEXT NOT NULL,
  PRIMARY KEY (venue_id, correction_id)
) WITHOUT ROWID;

CREATE INDEX report_corrections_by_day
  ON report_corrections (venue_id, business_day);

-- Table usage needs Events of a Session that arrive in any order: its
-- Segments, the Overrides of its times and its paid Bill. Each one is a
-- row here, and every Event of a Session works its usage out again from
-- them, in the same batch.

-- Each Segment, as its Events recorded it. Times are whole minutes since
-- the Unix epoch, with the seconds dropped as pricing drops them (P1).
-- `started_minute` comes from `SessionStarted.v1` or `SessionMoved.v1`,
-- `next_segment_id` from the move that ended it, and `ended_minute` from
-- `SessionStopped.v1` for the last one. Null until that Event arrives.
CREATE TABLE report_segments (
  venue_id         TEXT NOT NULL,
  segment_id       TEXT NOT NULL,
  session_id       TEXT NOT NULL,
  table_id         TEXT NOT NULL,
  started_minute   INTEGER,
  ended_minute     INTEGER,
  next_segment_id  TEXT,
  PRIMARY KEY (venue_id, segment_id)
) WITHOUT ROWID;

CREATE INDEX report_segments_by_session
  ON report_segments (venue_id, session_id);

-- Each time an Override of a Session's times changed, from
-- `SessionTimesOverridden.v1`. The newest Event id wins: ids are UUIDv7.
CREATE TABLE report_time_overrides (
  venue_id    TEXT NOT NULL,
  segment_id  TEXT NOT NULL,
  -- start or end.
  edge        TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  at_minute   INTEGER NOT NULL,
  PRIMARY KEY (venue_id, segment_id, edge, event_id)
) WITHOUT ROWID;

-- Each Session whose Bill is paid, with the Business day it closed on.
CREATE TABLE report_paid_sessions (
  venue_id      TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  bill_id       TEXT NOT NULL,
  business_day  TEXT NOT NULL,
  PRIMARY KEY (venue_id, session_id)
) WITHOUT ROWID;

-- Minutes each paid Session played on each Table, on the Business day its
-- Bill closed: one row per Session and Table, written only once every
-- Segment's times and the paid Bill have arrived.
CREATE TABLE report_table_usage (
  venue_id      TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  table_id      TEXT NOT NULL,
  business_day  TEXT NOT NULL,
  minutes       INTEGER NOT NULL,
  PRIMARY KEY (venue_id, session_id, table_id)
) WITHOUT ROWID;

CREATE INDEX report_table_usage_by_day
  ON report_table_usage (venue_id, business_day);

-- Each Table's name, from the newest `TableSaved.v1` or
-- `TableArchived.v1`, so a report names a Table without the VenueObject.
CREATE TABLE report_tables (
  venue_id  TEXT NOT NULL,
  table_id  TEXT NOT NULL,
  name      TEXT NOT NULL,
  named_by  TEXT NOT NULL,
  PRIMARY KEY (venue_id, table_id)
) WITHOUT ROWID;
