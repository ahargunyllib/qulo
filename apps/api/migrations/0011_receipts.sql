-- Receipts, which the `receipts` Handler stores from Events (#103, ADR
-- 0003 and 0012). Anyone with a Receipt's link reads it, without signing
-- in, so the page reads only these rows. Times are UTC. Append-only once
-- merged.

-- Each paid Bill's Receipt, frozen when the Bill closed, from
-- `BillPaid.v2`. One per Bill: a repeat of the Event finds the same token
-- and the same Bill, and changes nothing.
CREATE TABLE receipts (
  -- 128 random bits as base64url, made when the Bill closed. The link ends
  -- in it, and it never expires.
  token     TEXT PRIMARY KEY,
  venue_id  TEXT NOT NULL,
  bill_id   TEXT NOT NULL,
  paid_at   TEXT NOT NULL,
  -- The Receipt as `ReceiptSnapshot` encodes it to JSON.
  snapshot  TEXT NOT NULL
);

-- One Receipt per Bill. Also finds a Venue's Receipts, to erase them with
-- the Venue.
CREATE UNIQUE INDEX receipts_bill ON receipts (venue_id, bill_id);

-- What happened to a paid Bill after it closed: each collection and later
-- Write-off of its Balance owed, and each Correction. Keyed by the Bill,
-- not the token, so an entry whose Event arrives before `BillPaid.v2`
-- still joins its Receipt. The Event id is a UUIDv7, so it orders them.
CREATE TABLE receipt_history (
  venue_id  TEXT NOT NULL,
  bill_id   TEXT NOT NULL,
  event_id  TEXT NOT NULL,
  -- The entry as `ReceiptEntry` encodes it to JSON.
  entry     TEXT NOT NULL,
  PRIMARY KEY (venue_id, bill_id, event_id)
) WITHOUT ROWID;
