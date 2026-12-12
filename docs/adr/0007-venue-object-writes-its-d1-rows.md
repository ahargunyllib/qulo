# The VenueObject writes a Venue's D1 rows right after its own transaction

The Worker reads D1 to find a **User**'s **Venues** and each **Member**'s **Role** before it forwards a **Command**. Those facts change only through **Commands** in the `VenueObject` ([ADR 0002](./0002-one-durable-object-per-venue.md)). So, once a **Command** commits its state and **Events** in SQLite, the same `VenueObject` call writes the matching D1 rows: `venues`, `memberships`, `roles` and `invites`. Then it answers the Worker.

The D1 write is an idempotent upsert or delete, built from the **Events** the **Command** just wrote. If it fails, the **Command** still stands, because SQLite is the source of truth. The `VenueObject` retries the D1 write from its alarm, and from M4 a **Handler** that reacts to the same **Events** repairs any row that is still behind.

**Revisit when:** D1 writes from the `VenueObject` show up as a large share of its CPU time, or the M4 **Handler** proves fast enough to be the only writer.

## Considered Options

- **The Worker writes D1 after the `VenueObject` answers.** If the Worker dies between the two steps, D1 stays stale and no one retries. The `VenueObject` has the **Events** and an alarm, so it can retry.
- **Only a Handler, from the queue, in M4.** It's the cleanest design, but **Roles** would lag by seconds: a new **Member** would sign in and see no **Venue**. M1 also has no consumer yet.

## Consequences

- Right after a **Command**, D1 usually matches the `VenueObject`. The rare failure heals on the next alarm.
- Every D1 write for a **Venue** must be safe to repeat, the same rule as for **Handlers**.
- Deleting a **Venue** in M1 deleted its D1 rows on this path. Since #104 this path only marks the **Venue** deleted in D1, so every read skips it at once, and the `cleanup` **Handler** and a cron sweep erase the rows from the queue. See [Deleting a Venue](../architecture.md#deleting-a-venue).
