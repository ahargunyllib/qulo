-- The outbox's own state (#100, ADR 0003). The `events` rows with `sent_at`
-- null are the outbox: the alarm sends them to the queue and sets `sent_at`.
-- This one row counts the failed sends in a row, for the backoff, and
-- remembers whether D1's `outboxes_behind` lists the Venue, so cron wakes
-- it. Append-only once merged.

CREATE TABLE outbox (
  id        INTEGER PRIMARY KEY CHECK (id = 1),
  attempts  INTEGER NOT NULL,
  -- 1 while D1 lists the Venue in `outboxes_behind`.
  listed    INTEGER NOT NULL
);

-- An object that already holds a Venue has Events from before any alarm
-- sent them, and D1's migration lists every such Venue. A new object holds
-- none yet, so D1 doesn't list it.
INSERT INTO outbox (id, attempts, listed)
SELECT 1, 0, EXISTS (SELECT 1 FROM venue);
