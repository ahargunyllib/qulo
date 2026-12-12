# The event log is the outbox, delivered through Cloudflare Queues

Each **Command** writes its state change and its **Events** to the venue's SQLite in one transaction. The state tables stay the source of truth. The append-only `events` table is both the audit log and the outbox. A Durable Object alarm sends unsent events to one queue, `qulo-events`, packing them into as few messages as possible. One consumer passes each event to the **Handlers** that want it: reports, receipts, email and cleanup. Delivery is at least once. Each **Handler** records the events it has handled and skips repeats. A message that fails 5 times goes to a dead-letter queue.

Cloudflare Queues have been part of the Workers Free plan since February 2026, with 10,000 operations a day. That is about 3,300 delivered messages, which is why we send one message per batch, not one per event.

**Revisit when:** we need to rebuild state from events (full event sourcing), or queue operations approach the daily limit.

## Considered Options

- **Full event sourcing.** State would be rebuilt by replaying events. It's more impressive, but it brings snapshots, rebuild times and migrating old event formats. We keep the log, so we can still replay it into read models later.
- **Write to D1, then send to the queue in the same request.** This is a dual write: if the request dies between the two steps, the event is lost. The outbox avoids that.
- **One queue per handler.** Each extra queue multiplies queue operations on a tight daily budget. One queue with a dispatching consumer costs the same no matter how many handlers we add.
- **Send the live Board through the queue.** Queue batching adds seconds. The `VenueObject` pushes to WebSockets directly instead.

## Consequences

- Every **Handler** must give the same result when it sees an event twice. Tests replay messages to prove it. A **Handler** with a side effect outside D1, such as the `email` **Handler**, can't commit it with its `handled_events` row. It claims the work in D1 first and calls the outside service with an idempotency key from the **Event** id ([Invite emails](../architecture.md#invite-emails)).
- Event schemas are a permanent contract. Types are versioned, such as `SessionStarted.v1`. Merged versions never change, and CI checks this.
- Read models lag a few seconds behind. The **Receipt** page says the **Receipt** is on its way until its snapshot arrives.
- Queue messages are kept for 24 hours on the Free plan, so a long outage of the consumer needs the cron resend to recover.
