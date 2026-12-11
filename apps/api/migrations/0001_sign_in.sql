-- Users, their auth sessions, and Magic links. Every timestamp is an ISO 8601 string in UTC.

CREATE TABLE users (
  id              TEXT PRIMARY KEY,
  email           TEXT NOT NULL UNIQUE,
  name            TEXT,
  google_subject  TEXT UNIQUE,
  created_at      TEXT NOT NULL
);

-- Only a hash of the token is stored. The token itself lives in the browser's cookie.
CREATE TABLE auth_sessions (
  id          TEXT PRIMARY KEY,
  token_hash  TEXT NOT NULL UNIQUE,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at  TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX auth_sessions_user_id ON auth_sessions (user_id);

-- A used link keeps its row, so opening it again can say "already used".
CREATE TABLE magic_links (
  token_hash  TEXT PRIMARY KEY,
  email       TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX magic_links_expires_at ON magic_links (expires_at);
