-- Venues whose outbox may hold old unsent Events (#100, ADR 0003). Cron wakes
-- only these, never every Venue. A VenueObject lists itself when the queue
-- refuses a send, and takes itself off once its outbox is empty. Times are
-- UTC. Append-only once merged.

CREATE TABLE outboxes_behind (
  venue_id  TEXT PRIMARY KEY,
  -- When its oldest unsent Event was written, as it was listed.
  since     TEXT NOT NULL,
  -- When cron last woke it. Null until then, so a new row is woken first.
  woken_at  TEXT
);

-- Every Venue before this migration wrote Events that no alarm sent, since
-- nothing sent them until now. Cron wakes each one until its outbox is empty.
INSERT INTO outboxes_behind (venue_id, since)
SELECT id, created_at FROM venues;
