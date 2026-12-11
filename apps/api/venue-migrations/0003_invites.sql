-- Invites to join this Venue (ADR 0002). An Invite is pending until it is
-- accepted, revoked or past `expires_at`. Append-only once merged.

CREATE TABLE invites (
  id           TEXT PRIMARY KEY,
  email        TEXT NOT NULL,
  role_id      TEXT NOT NULL,
  -- The SHA-256 of the link's token, as hex. The token itself is never stored.
  token_hash   TEXT NOT NULL UNIQUE,
  invited_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  revoked_at   TEXT,
  revoked_by   TEXT,
  accepted_at  TEXT,
  accepted_by  TEXT
);
CREATE INDEX invites_email ON invites (email);

-- Whether this Venue is a Demo venue, which can't send Invites or any email.
-- Demo venues come in M5, so every Venue so far is real.
ALTER TABLE venue ADD COLUMN demo INTEGER NOT NULL DEFAULT 0;
