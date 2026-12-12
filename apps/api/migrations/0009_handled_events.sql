-- What the queue consumer has done and what it couldn't do (#101, ADR 0003).
-- Times are UTC. Append-only once merged.

-- Each Event a Handler has handled. A Handler writes its row in the same D1
-- batch as its own writes, so both commit or neither does, and the consumer
-- skips an Event the Handler has seen. Keyed by the Event first, so one
-- query finds every Handler's row for a message's Events.
CREATE TABLE handled_events (
  event_id    TEXT NOT NULL,
  handler     TEXT NOT NULL,
  handled_at  TEXT NOT NULL,
  PRIMARY KEY (event_id, handler)
) WITHOUT ROWID;

-- Queue messages that failed. The consumer writes a row on each failed try
-- and deletes it when a later try works. The dead-letter queue's consumer
-- sets `dead_at` once the message failed every try, and the operator page
-- lists those. Replaying one sets `replayed_at`; if it fails every try
-- again, `dead_at` moves on and `replayed_at` clears.
CREATE TABLE failed_messages (
  -- The SHA-256 of the body's JSON, as hex: the same on every try and in
  -- the dead-letter queue, whatever the queue's own message id is.
  id               TEXT PRIMARY KEY,
  body             TEXT NOT NULL,
  -- From the body, when it decodes. Null or 0 when it doesn't.
  venue_id         TEXT,
  events           INTEGER NOT NULL,
  -- The Event types, each once, as a JSON array.
  event_types      TEXT NOT NULL,
  first_event_id   TEXT,
  last_event_id    TEXT,
  -- The tries and the last error the consumer recorded. Null when it
  -- recorded none, such as when D1 was down too.
  attempts         INTEGER,
  error            TEXT,
  first_failed_at  TEXT NOT NULL,
  last_failed_at   TEXT NOT NULL,
  dead_at          TEXT,
  replayed_at      TEXT,
  replayed_by      TEXT
);

-- The operator page reads only dead letters, newest first.
CREATE INDEX failed_messages_dead ON failed_messages (dead_at)
  WHERE dead_at IS NOT NULL;
