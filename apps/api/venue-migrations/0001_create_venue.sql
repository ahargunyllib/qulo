-- One Venue's own data, in its VenueObject's SQLite (ADR 0002).
-- Every timestamp is an ISO 8601 string in UTC. Append-only once merged.

-- One row: the Venue this object holds.
CREATE TABLE venue (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  owner_id    TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

-- Every Venue setting, one row each. `value` is JSON.
CREATE TABLE settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- The Roles this Venue made. The Owner is built in, so it has no row here.
CREATE TABLE roles (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  -- A JSON array of Permissions.
  permissions  TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

-- `role_id` is `owner` for the Owner, else the id of a row in `roles`.
CREATE TABLE members (
  user_id    TEXT PRIMARY KEY,
  role_id    TEXT NOT NULL,
  joined_at  TEXT NOT NULL
);

-- The append-only Event log, and the outbox: `sent_at` stays null until the
-- alarm sends the Event to the queue (ADR 0003).
CREATE TABLE events (
  id              TEXT PRIMARY KEY,
  type            TEXT NOT NULL,
  venue_id        TEXT NOT NULL,
  actor_id        TEXT NOT NULL,
  correlation_id  TEXT NOT NULL,
  occurred_at     TEXT NOT NULL,
  -- JSON
  payload         TEXT NOT NULL,
  sent_at         TEXT
);
CREATE INDEX events_unsent ON events (id) WHERE sent_at IS NULL;

-- Events whose D1 rows haven't been written yet. The alarm writes them and
-- deletes the row (ADR 0007).
CREATE TABLE d1_behind (
  event_id  TEXT PRIMARY KEY REFERENCES events (id),
  attempts  INTEGER NOT NULL DEFAULT 0
);
