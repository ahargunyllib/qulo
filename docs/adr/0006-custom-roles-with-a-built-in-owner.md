# Custom Roles with a built-in Owner, checked by one policy function

Every billiard hall splits work differently. In one hall the cashier may give discounts. In another, only the owner may. So a **Role** is a named set of **Permissions** that each **Venue** makes for itself. The list of **Permissions** is fixed in code, in `packages/domain`. Which **Permissions** each **Role** holds is data in the **Venue**.

The **Owner** is the one built-in **Role**. It holds every **Permission** and can't be edited or deleted. A **Venue** always has exactly one **Owner**, at first the **User** who created it. The **Owner** can hand the **Role** to another **Member**. A new **Venue** also gets two starter **Roles**, Admin and Cashier. The **Venue** can edit or delete them like any **Role** it made.

Every permission check goes through one pure function in `packages/domain`: `can(actor, action, resource)`. The `VenueObject` calls it before every **Command**, and the web app asks it what to show. It is tested with a table of cases.

`can()` applies these rules on top of the actor's **Permissions**:

- Only the **Owner** can delete the **Venue** or hand over the **Owner** **Role**. No other **Role** can be granted these.
- A **Member** can't change their own **Role**, and can't grant a **Permission** that their own **Role** doesn't hold.
- A paid **Bill** changes only through a **Correction**, which needs its own **Permission** ([ADR 0009](./0009-overrides-and-corrections.md)).
- A **Demo venue** can't send **Invites** or any email.

**Revisit when:** a **Permission** has to depend on more than the **Role** and the resource's state, such as a cap on how big a discount each **Role** may give.

## Considered Options

- **Two fixed Roles, Admin and Cashier.** This was our first decision. It is simple and easy to test, but every hall we imagined wanted a different line between the two. We dropped it before any code used it.
- **Fixed Roles with on and off switches for a few Cashier rights.** It covers common cases, but the next hall wants a third **Role**, such as a floor lead.
- **No built-in Role at all.** Then a **Venue** needs a rule such as "someone must always be able to manage **Roles**", and a careless edit could still lock everyone out. A built-in **Owner** that can't be edited makes that impossible.
- **A policy engine with a policy language (full ABAC).** Too much for a fixed list of **Permissions** and a few resource rules.

## Consequences

- Adding an action means adding a **Permission**, or mapping the action to an existing one, plus rows in the policy test table. A missing row fails the test.
- The `roles` table lives in the `VenueObject`'s SQLite, and D1 keeps a copy so the Worker can check reads, such as reports, without calling the `VenueObject` ([ADR 0007](./0007-venue-object-writes-its-d1-rows.md)).
- The setup and **Member** screens must explain **Permissions** in plain words, because an **Owner** now designs **Roles** instead of choosing from two.
