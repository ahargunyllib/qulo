-- Venues, their Roles and their Members, as copies the Worker reads to check a Member's Role.
-- Only a VenueObject writes these rows, right after its own transaction (ADR 0007).

CREATE TABLE venues (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  owner_id    TEXT NOT NULL,
  demo        INTEGER NOT NULL DEFAULT 0,
  -- Set only for a Demo venue.
  expires_at  TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX venues_owner_id ON venues (owner_id);

-- The Roles a Venue made. The Owner is built in, so it has no row here.
CREATE TABLE roles (
  venue_id     TEXT NOT NULL REFERENCES venues (id) ON DELETE CASCADE,
  id           TEXT NOT NULL,
  name         TEXT NOT NULL,
  -- A JSON array of Permissions.
  permissions  TEXT NOT NULL,
  PRIMARY KEY (venue_id, id)
);

-- `role_id` is `owner` for the Owner, else the id of a row in `roles`.
CREATE TABLE memberships (
  venue_id  TEXT NOT NULL REFERENCES venues (id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role_id   TEXT NOT NULL,
  PRIMARY KEY (venue_id, user_id)
);
CREATE INDEX memberships_user_id ON memberships (user_id);
