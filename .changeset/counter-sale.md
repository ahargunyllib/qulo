---
"api": minor
---

Sell at the counter with a Counter sale: a Bill with Orders and no Table or Session (ADR 0010). A Member with `add-orders` presses "New Counter sale" in "Awaiting payment" on the Board, with an optional label of up to 40 characters such as "Bar, Budi", and adds and voids Orders on it as on a Session. Open Counter sales show in "Awaiting payment" beside the stopped Sessions, with their food and drinks, on every tablet within a second. Table time and the Minimum charge never apply to one: `computeBill` takes a `counter-sale` Bill and prices only its Orders, discount, service charge, tax and rounding. An empty Counter sale can be cancelled, and one with Orders once every Order is voided. `can()` checks each Command in the Worker and again in the VenueObject, which writes `CounterSaleStarted.v1` and `CounterSaleCancelled.v1`. Migration `0012_counter_sales.sql` adds the label and the cancel to `bills`.
