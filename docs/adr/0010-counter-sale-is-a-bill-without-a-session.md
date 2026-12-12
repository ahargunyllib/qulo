# A Counter sale is a Bill with no Table or Session

Halls sell food and drinks to people who aren't playing, such as a drink for someone watching a game. The owner decided on 12 December 2026 that staff can sell **Menu items** without a **Session**, as a **Counter sale**.

A **Counter sale** is a **Bill** with **Orders** and no **Table** or **Session**. **Orders** belong to a **Bill**, not to a **Session**, and every **Session** has exactly one **Bill**, so a **Counter sale** holds **Orders** the same way: a **Member** adds and voids them as on a **Session**, with the same **Permissions** and **Events**. Its **Bill** has **Orders**, a discount, a service charge, tax and **Payments** only. Table time and the **Minimum charge** never apply to it.

- A **Member** with `add-orders` starts a **Counter sale** from the **Board**, with an optional label of up to 40 characters, such as "Bar, Budi". Selling at the counter is only adding **Orders**, so it needs no **Permission** of its own.
- An open **Counter sale** shows in the "Awaiting payment" list beside the stopped **Sessions**, on every tablet within a second, until it is paid.
- An empty **Counter sale** can be cancelled, and one with **Orders** once every **Order** is voided, by a **Member** with `add-orders`, before it is paid. A cancelled **Counter sale** owes nothing, and its **Bill** and **Orders** stay on record.
- Starting one writes `CounterSaleStarted.v1`, and cancelling one writes `CounterSaleCancelled.v1`. Each is a **Command** in the `VenueObject` ([ADR 0002](./0002-one-durable-object-per-venue.md)), checked through `can()` ([ADR 0006](./0006-custom-roles-with-a-built-in-owner.md)).

**Revisit when:** a **Venue** wants a **Counter sale** to become a **Session**'s **Bill**, such as a group that orders at the bar and then takes a **Table**.

## Considered Options

- **Only sell on a Session.** Staff would start a **Session** on a free **Table** to sell a drink, which bills table time and blocks the **Table**. Or they would sell outside Qulo, and the night's report would miss it.
- **A Counter sale as its own record, beside Bills.** **Orders**, discounts and **Payments** would need a second owner, and every M3 ticket would handle two kinds of thing. One **Bill** with an optional **Session** keeps one path.
- **A Permission of its own to sell at the counter.** It adds a choice to every **Role** without a real difference: whoever may add **Orders** to a **Session** may add them at the counter.

## Consequences

- `bills.session_id` is null for a **Counter sale**. Its `label`, `cancelled_at` and `cancelled_by` stay null on a **Session**'s **Bill**.
- The pricing engine takes a **Counter sale** as a `counter-sale` kind of **Bill**: it skips table time, the **Package** and the **Minimum charge**, then prices **Orders**, discount, service charge, tax and total rounding as for any **Bill**.
- Every later M3 ticket, the **Bill**, discount, **Overrides**, **Payments**, **Balance owed** and **Corrections**, works on a **Bill**, so it serves **Sessions** and **Counter sales** alike.
- Reports (M4) count a **Counter sale**'s **Orders** as food and drinks, with no table time.
