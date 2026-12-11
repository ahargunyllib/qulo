-- Counting recent Magic links, per email and per day, limits how many emails sign-in sends.

CREATE INDEX magic_links_email_created_at ON magic_links (email, created_at);
CREATE INDEX magic_links_created_at ON magic_links (created_at);
