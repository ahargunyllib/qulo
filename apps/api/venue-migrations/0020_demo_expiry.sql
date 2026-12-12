-- When cron deletes this Venue, for a Demo venue (#114). Null for a real
-- Venue. UTC. Append-only once merged.
ALTER TABLE venue ADD COLUMN expires_at TEXT;
