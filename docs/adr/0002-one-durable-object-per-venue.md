# One Durable Object per venue owns its writes and its data

Every write to a **Venue** goes through that venue's Durable Object, `VenueObject`. It handles **Commands** one at a time, so two cashiers can never start the same **Table**, and a **Bill** can never be paid twice. The venue's data lives in the object's own SQLite database, through `@effect/sql-sqlite-do`. That gives one database per tenant. The same object holds the **Board**'s WebSockets, so a change reaches every tablet as soon as it is saved. D1 keeps only what is shared across venues: users, auth sessions, memberships, the venue list, receipts and read models.

This is different from `padukan`, which keeps everything in D1.

**Revisit when:** we need queries across many venues on live data, or one venue's traffic is too much for one object.

## Considered Options

- **Everything in D1, keyed by `venue_id`, with a Durable Object only as a lock and broadcaster.** It's simpler to operate and you can inspect it in the D1 console. But each write touches two systems, venues are separated only by a `WHERE` clause, and the lock and the data can disagree.
- **Everything in D1 with no Durable Object.** Rejected: D1 alone can't stop two cashiers starting the same table at the same moment without careful conditional writes everywhere, and there's no live board.

## Consequences

- Queries across venues on live data are hard. We don't need them: reports come from read models in D1.
- Schema migrations run inside each `VenueObject` when it starts. Merged migrations are append-only, and tests run every migration from empty.
- There's no console to browse venue data. We add an Admin-only debug export if we need one.
- Deleting a venue means wiping the object's storage and then cleaning D1 through `VenueDeleted`.
