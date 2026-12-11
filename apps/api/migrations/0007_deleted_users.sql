-- When a User deleted their account. Their row stays, with no email, name or
-- Google subject, because removed membership rows still point at it: a
-- removed Member's row is the marker that keeps a late older Event from
-- bringing them back (ADR 0007), and deleting the User would cascade to it.
-- The email becomes `deleted:<id>`, which is not an email, so it can sign up
-- again as a new User.

ALTER TABLE users ADD COLUMN deleted_at TEXT;
