-- Invites, as copies the Worker reads to find the Venue of an Invite link.
-- Only a VenueObject writes these rows, right after its own transaction
-- (ADR 0007). Its own `invites` table decides whether an Invite still works.

CREATE TABLE invites (
  venue_id     TEXT NOT NULL REFERENCES venues (id) ON DELETE CASCADE,
  id           TEXT NOT NULL,
  email        TEXT NOT NULL,
  role_id      TEXT NOT NULL,
  -- The SHA-256 of the link's token, as hex. The token itself is never stored.
  token_hash   TEXT NOT NULL UNIQUE,
  expires_at   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  revoked_at   TEXT,
  accepted_at  TEXT,
  PRIMARY KEY (venue_id, id)
);
-- Invite emails are counted per UTC day, to keep some of Resend's daily limit.
CREATE INDEX invites_created_at ON invites (created_at);
