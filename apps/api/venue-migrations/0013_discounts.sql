-- The discount on a Bill (#82): a percentage or an amount, given by a
-- Member with `apply-discounts`, with a reason, until the Bill is paid. It
-- works the same on a Session's Bill and a Counter sale. Only the
-- VenueObject reads it, so D1 has no copy (ADR 0007). The row keeps the
-- discount in force. Every change, with the one before it, is an Event
-- (DiscountApplied.v1 or DiscountRemoved.v1). Append-only once merged.

-- Whole basis points, from 0 (0%) to 10000 (100%). Null for an amount or no
-- discount.
ALTER TABLE bills ADD COLUMN discount_percent INTEGER;
-- Whole rupiah, as given. Pricing caps it at the subtotal (P9). Null for a
-- percentage or no discount.
ALTER TABLE bills ADD COLUMN discount_amount INTEGER;
-- Trimmed, up to 200 characters. Null without a discount.
ALTER TABLE bills ADD COLUMN discount_reason TEXT;
-- When and by whom the discount in force was given, from the server clock
-- in UTC. Null without a discount.
ALTER TABLE bills ADD COLUMN discounted_at TEXT;
ALTER TABLE bills ADD COLUMN discounted_by TEXT;
