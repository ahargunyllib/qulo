-- Overrides of a Session's times (#63, ADR 0009). A recorded time in
-- `sessions` and `segments` is never rewritten: each time an Override
-- replaces is a row here, and pricing and the Board use the effective time,
-- the newest row's, or the recorded one. Only the VenueObject reads them, so
-- D1 has no copy (ADR 0007). Append-only once merged.

CREATE TABLE session_time_overrides (
  -- The `SessionTimesOverridden.v1` Event that made it. A UUIDv7, so the
  -- newest Override of a time sorts last.
  event_id        TEXT NOT NULL,
  session_id      TEXT NOT NULL REFERENCES sessions (id),
  -- The time is the Segment's start or end. A start after the first is a
  -- move, which also ends the Segment before it. Only the last Segment's
  -- end, the stop, is kept as an end.
  segment_id      TEXT NOT NULL REFERENCES segments (id),
  edge            TEXT NOT NULL CHECK (edge IN ('start', 'end')),
  -- The time in force before this Override, and the new one, in UTC.
  previous_at     TEXT NOT NULL,
  at              TEXT NOT NULL,
  -- Trimmed, up to 200 characters.
  reason          TEXT NOT NULL,
  overridden_by   TEXT NOT NULL,
  -- From the server clock.
  overridden_at   TEXT NOT NULL,
  PRIMARY KEY (event_id, segment_id, edge)
);
-- The Board reads the Overrides of its running and awaiting Sessions.
CREATE INDEX session_time_overrides_session
  ON session_time_overrides (session_id, event_id);
