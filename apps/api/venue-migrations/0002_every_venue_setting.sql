-- Every Venue setting known in M1 (ADR 0008). A Venue created before this
-- migration has only `timeZone` and `businessDayCutoff`, so it gets the
-- suggested answer of every other setting, the same answers setup selects.
-- Its Owner can change them on the settings page. A new object, with no
-- Venue yet, gets nothing: Create Venue writes every setting.
-- Append-only once merged.

INSERT OR IGNORE INTO settings (key, value)
SELECT column1, column2
FROM (
  VALUES
    ('roundingStep', '15'),
    ('roundingDirection', '"up"'),
    ('graceMinutes', '0'),
    ('minimumCharge', '0'),
    ('minimumChargeAppliesTo', '"open-sessions"'),
    ('packageOvertime', '"rate-rules"'),
    ('packageOnMove', '"keeps-counting"'),
    ('packageWarningMinutes', '5'),
    ('serviceCharge', '0'),
    ('serviceChargeAppliesTo', '"table-and-orders"'),
    ('tax', '0'),
    ('pricesIncludeTax', 'false'),
    ('taxIncludesServiceCharge', 'true'),
    ('totalRounding', '"none"'),
    ('paymentMethods', '["Cash","QRIS","E-wallet"]'),
    ('correctionsCountToward', '"correction-day"'),
    ('receiptName', 'null'),
    ('receiptAddress', 'null'),
    ('receiptTaxId', 'null'),
    ('receiptFooter', 'null')
)
WHERE EXISTS (SELECT 1 FROM venue);
