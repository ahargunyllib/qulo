-- Receipts (#103, ADR 0012). Closing a Bill makes its Receipt's token: 128
-- random bits as base64url, kept on the Bill and carried in `BillPaid.v2`,
-- so the paid Bill shows the Receipt's link at once and a repeat of the
-- Event finds the same Receipt. The `receipts` Handler stores the Receipt
-- in D1. Append-only once merged.

-- Null until the Bill closes, and for a Bill paid before Receipts: its
-- `BillPaid.v1` carried no token, so it has no Receipt.
ALTER TABLE bills ADD COLUMN receipt_token TEXT;
