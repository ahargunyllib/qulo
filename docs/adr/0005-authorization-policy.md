# Two roles and a few resource rules, in one pure policy function

Every permission check goes through one function in `packages/domain`: `can(actor, action, resource)`. The `VenueObject` calls it before every **Command**. The function is pure, so it is tested with a table of cases: one row per role, action and resource state.

There are two **Roles**:

- **Admin** can do everything in the **Venue**.
- **Cashier** can run **Sessions**, **Orders** and checkout, and see today's report. A Cashier can't change rates, packages, the menu, staff or settings, and can't apply discounts.

A few rules also look at the resource:

- an **Order** can be voided only while its **Session** is unpaid
- nobody can change a paid **Bill**
- a **Venue** must keep at least one **Admin**
- a **Demo venue** can't send **Invites** or any email

**Revisit when:** venues ask for custom roles, or the number of resource rules grows past what one table of tests can show clearly.

## Considered Options

- **Role checks scattered through handlers.** Easy at first, but impossible to review or test as a whole.
- **A policy engine with a policy language (full ABAC).** Too much for two roles and four rules.

## Consequences

- Adding an action means adding rows to the policy test table. A missing row fails the test.
- The UI asks the same policy what to show, so hidden buttons and server checks never disagree.
