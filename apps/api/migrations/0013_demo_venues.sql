-- Demo venues and their visitors (#114, #115). Times are UTC. Append-only
-- once merged.

-- When cron deletes a Demo venue's temporary User, with their auth sessions
-- and memberships. Null for every real User. The visitors not yet expired
-- are the Demo venues made in the last 24 hours, which the daily cap counts.
ALTER TABLE users ADD COLUMN expires_at TEXT;
CREATE INDEX users_expires_at ON users (expires_at)
  WHERE expires_at IS NOT NULL;

-- Finds the Demo venues past their expiry.
CREATE INDEX venues_demo_expires_at ON venues (expires_at)
  WHERE demo = 1;
