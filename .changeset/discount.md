---
"api": minor
---

Give a discount on a Bill. A Member with `apply-discounts` gives one from the Bill of a Session or a Counter sale, as a percentage from 0% to 100% with up to two decimals (stored as basis points) or an amount in whole rupiah, with a reason of up to 200 characters, and changes it or takes it off until the Bill is paid. The Bill shows the discount Line with its reason, caps an amount at the subtotal and says so (P9), and prices the service charge and tax after it (P11). A Playing Table's "Bill so far" takes it off on every tablet within a second. `POST /api/venues/:venueId/bills/:billId/discount` is a Command in the VenueObject, checked by `can()` in the Worker and again with whether the Bill is paid, that writes `DiscountApplied.v1` or `DiscountRemoved.v1` with who, when, the discount before and after, and why. Migration `0013_discounts.sql` adds the discount to `bills`.
