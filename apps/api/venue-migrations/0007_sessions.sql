-- The Venue's Sessions and their Segments (ADR 0002). Only the VenueObject
-- reads them, so D1 has no copy (ADR 0007). Times are UTC, from the server
-- clock. A Session has one Segment per Table played: Move a Session (#61)
-- ends one and starts the next. An Override of a time (#63) is its own row and
-- Event and never rewrites a recorded time here. Append-only once merged.

CREATE TABLE sessions (
  id              TEXT PRIMARY KEY,
  -- `open` or `package`.
  kind            TEXT NOT NULL CHECK (kind IN ('open', 'package')),
  -- JSON, for a Package session only: the Package's id and name and the terms
  -- it copied when it started (#60). Null for an Open session.
  package         TEXT,
  started_at      TEXT NOT NULL,
  started_by      TEXT NOT NULL,
  -- Null while the Session runs. Once set, it is awaiting payment.
  stopped_at      TEXT,
  stopped_by      TEXT,
  -- Set at the stop, from the pricing engine: the Venue's pricing settings
  -- then (JSON), the minutes played and billed, and the table time in whole
  -- rupiah. With each Segment's Rate rules version, they reproduce the price.
  pricing_settings TEXT,
  minutes         INTEGER,
  billed_minutes  INTEGER,
  table_time      INTEGER
);
CREATE INDEX sessions_stopped ON sessions (stopped_at) WHERE stopped_at IS NOT NULL;

CREATE TABLE segments (
  id                  TEXT PRIMARY KEY,
  session_id          TEXT NOT NULL REFERENCES sessions (id),
  -- The Segment's place in its Session, from 0.
  position            INTEGER NOT NULL,
  table_id            TEXT NOT NULL REFERENCES tables (id),
  -- The Table's Table type when the Segment started.
  table_type_id       TEXT NOT NULL,
  -- The Table type's Rate rules version in force when the Segment started.
  -- It prices the Segment, so a later rate change never reprices it.
  rate_rules_version  INTEGER NOT NULL,
  started_at          TEXT NOT NULL,
  -- Null while it runs.
  ended_at            TEXT,
  FOREIGN KEY (table_type_id, rate_rules_version)
    REFERENCES rate_rules (table_type_id, version),
  UNIQUE (session_id, position)
);
-- A Table plays at most one running Segment. Start Session checks first, in
-- its transaction; this index makes a second one impossible.
CREATE UNIQUE INDEX segments_running ON segments (table_id) WHERE ended_at IS NULL;
