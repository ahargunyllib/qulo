-- The `email` and `cleanup` Handlers (#104, ADR 0003 and 0007). Times are
-- UTC. Append-only once merged.

-- Set by the VenueObject's D1 write of `VenueDeleted.v1`, so every list and
-- the one-Venue rule skip the Venue at once. The `cleanup` Handler deletes
-- the row from the queue.
ALTER TABLE venues ADD COLUMN deleted_at TEXT;

-- Each invite email the `email` Handler started to send, claimed before it
-- calls Resend. A retry of the same Event finds its claim and sends with the
-- same idempotency key, which Resend keeps for 24 hours, so a person gets
-- one email. The rows count today's invite emails against the daily limit.
-- No email address or token: the Event has those.
CREATE TABLE invite_emails (
  -- The `MemberInvited.v2` Event's id.
  event_id    TEXT PRIMARY KEY,
  venue_id    TEXT NOT NULL,
  claimed_at  TEXT NOT NULL
);
CREATE INDEX invite_emails_claimed_at ON invite_emails (claimed_at);
CREATE INDEX invite_emails_venue ON invite_emails (venue_id);

-- Deleted Venues whose D1 rows the cleanup sweep is still erasing, a few at
-- a time, so a long history never takes a large part of D1's daily writes.
-- Each stays listed for a day after the delete, so rows a late Event writes
-- are erased too.
CREATE TABLE venue_cleanups (
  venue_id    TEXT PRIMARY KEY,
  deleted_at  TEXT NOT NULL,
  -- When the sweep last erased rows of it. Null until then, so a new row
  -- is swept first.
  swept_at    TEXT
);

-- Finds a deleted Venue's dead letters, to erase them with it.
CREATE INDEX failed_messages_venue ON failed_messages (venue_id);
