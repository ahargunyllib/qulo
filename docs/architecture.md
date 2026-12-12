# Architecture

Qulo is one Cloudflare Worker written in Effect 4. Each **Venue** has a Durable Object that handles every write for that venue, one at a time, and keeps the venue's data in its own SQLite database. Each write also records **Events** in the same transaction. A queue carries those events to **Handlers** that build reports, store receipts, send email and clean up. Words in bold are defined in the [glossary](../GLOSSARY.md).

## Stack (versions checked 11 December 2026)

| Layer | Choice | Version |
| --- | --- | --- |
| Language and runtime | TypeScript on Cloudflare Workers. Node 24 and pnpm through Vite+ for tooling. |  |
| Core | `effect` | 4.2.1 |
| HTTP API | `effect/http-api`, with a typed client shared with the web app | in `effect` |
| Venue data | `effect/sql` with `@effect/sql-sqlite-do`, inside each venue's Durable Object | 4.2.1 |
| Shared data | `effect/sql` with `@effect/sql-d1` | 4.2.1 |
| Schemas and events | `effect/Schema` tagged classes in `packages/domain` | in `effect` |
| Web app | `effect/ui`, the same setup as `padukan`. Served as the Worker's Static Assets. | 4.2.1 |
| Sign-in | Google OpenID Connect and magic links, written in Effect. See [ADR 0004](./adr/0004-google-and-magic-link-sign-in.md). | in `effect` |
| Email | Resend, behind a `Mailer` service | free tier |
| Bot protection | Cloudflare Turnstile | free |
| Infrastructure | `alchemy`, `@alchemy.run/cloudflare` | 2.0.0 beta, pinned |
| Testing | `vite-plus/test` (Vitest) for every test, with in-memory SQLite stand-ins for D1 and the `VenueObject`'s storage. See [Testing](#testing). | in `vite-plus` |
| Tooling | Vite+ (`vp`): Oxlint and Oxfmt with Ultracite, tsgo, knip, Changesets | same as `padukan` |

## Runtime topology

```text
                     qulo.ahargunyllib.dev
                              │
            ┌─────────────────▼──────────────────┐
            │ Worker "qulo"                      │
            │                                    │
 browser ──▶│ Static Assets   (/, /app, receipts)│
            │ fetch           (/api/*)           │──── D1: users, auth sessions,
            │ queue           (event handlers)   │     memberships, venues,
            │ scheduled       (cron jobs)        │     receipts, read models
            └───────┬──────────────▲─────────────┘
       commands,    │              │ batches of events
       WebSockets   │              │
            ┌───────▼──────────┐   │
            │ VenueObject      │   │
            │ (one per Venue)  │───┘ alarm sends unsent events
            │ SQLite: tables,  │     to the "qulo-events" queue
            │ sessions, orders,│
            │ bills, events    │     failed 5 times ──▶ "qulo-events-dlq"
            └──────────────────┘
```

- **One Worker** exports the `fetch`, `queue` and `scheduled` handlers and the `VenueObject` class. One deploy, one set of bindings, and same-origin cookies.
- **`/api`** checks the auth session, looks up the user's **Role** in the venue, and forwards **Commands** to that venue's `VenueObject`. Reads for reports and receipts go to D1. A report asks the `VenueObject` only which **Business day** is today, never for its numbers.
- **The `VenueObject`** handles **Commands** one at a time. It checks the policy, writes state and **Events** in one SQLite transaction, pushes the change to every connected **Board**, and sets an alarm to send the events on.
- **The queue consumer** receives batches of **Events** and passes each one to every **Handler** that wants it. A second consumer stores the **Dead letters** from `qulo-events-dlq` in D1, for the hidden operator page.
- **Cron** runs every 15 minutes. It wakes the **Venues** that D1 lists with old unsent events, never every **Venue**, and erases the D1 rows of up to 2 deleted **Venues** (see [Deleting a Venue](#deleting-a-venue)). It also deletes up to 5 expired **Demo venues** a run, and their visitors (see [Demo venues](#demo-venues)).

## Repository layout

```text
apps/
  api/        Worker entry, VenueObject, HTTP handlers, queue handlers, alchemy.run.ts
  web/        effect/ui web app, built to Static Assets
packages/
  domain/     Schemas, Events, pricing, policy, business day. Pure, no I/O.
  api/        The HttpApi definition shared by api and web
```

`packages/domain` has no I/O at all. Pricing, the policy and the business day are plain functions, tested with tables of cases.

## Writes: commands in the VenueObject

Every change to a venue is a **Command** sent to its `VenueObject`:

1. The Worker checks the auth session and the **Member**'s **Role** in D1.
2. It calls the `VenueObject` with the **Command**, the actor and a correlation ID.
3. The `VenueObject` loads what it needs from its SQLite database and runs the pure policy check, `can(actor, action, resource)`.
4. It runs the domain logic and gets the new state and a list of **Events**.
5. It writes the state and the **Events** in one transaction. Either both are saved or neither is.
6. If the **Command** changed a **Venue**, its **Members**, **Roles** or **Invites**, it updates the matching D1 rows, safely repeatable, before it answers. A failed D1 write is retried from the alarm. See [ADR 0007](./adr/0007-venue-object-writes-its-d1-rows.md).
7. If its **Events** changed the **Board**, it sends the whole **Board** to every WebSocket on it. See [The live Board](#the-live-board).
8. In the same transaction, it sets the alarm to send the new **Events** on within 10 seconds, unless the alarm is already set for sooner. See [Sending Events](#sending-events).

Because the `VenueObject` handles one **Command** at a time, two cashiers can't start the same **Table**, and a **Bill** can't be paid twice. See [ADR 0002](./adr/0002-one-durable-object-per-venue.md).

## Events: the outbox and the queue

The `events` table in each venue's SQLite is append-only. It is the audit log and the outbox at the same time. See [ADR 0003](./adr/0003-event-log-as-outbox-with-queues.md).

- **Event IDs** are UUIDv7, so they sort by time.
- **Every event** carries `venueId`, `actorId`, `correlationId`, `occurredAt` and a versioned type, such as `SessionStarted.v1`.
- **Sending.** The alarm reads unsent events in order and packs them into queue messages of up to 64 KB, because Queues charge per 64 KB chunk. After the queue accepts them, the alarm marks them as sent. If sending fails, the alarm retries with backoff. A cron job also wakes any `VenueObject` with old unsent events. See [Sending Events](#sending-events).
- **Receiving.** The consumer gets message batches and runs each event through the **Handlers** that want it. Delivery is at least once, so each **Handler** records `(handler, event_id)` in D1's `handled_events`, in the same batch as its own writes, and skips events it has already seen. See [Handlers](#handlers).
- **Failures.** A message that fails is tried again after 30 seconds, then twice as long each time. After 5 tries it goes to `qulo-events-dlq`, whose consumer stores it in D1 as a **Dead letter**. An **Operator** replays it from a hidden page. See [Dead letters](#dead-letters).

### Sending Events

The **Events** whose `sent_at` is null are the outbox. The partial index `events_unsent` holds only those, so finding them never reads the whole log. Built in #100.

- **When.** `appendEvents` sets the alarm inside the **Command**'s transaction, for 10 seconds after the **Command**. The `VenueObject` has one alarm, and `VenueAlarm.wakeAt` keeps an earlier one, so every **Command** in those 10 seconds shares one alarm and one message. A read sets nothing.
- **What one alarm sends.** It reads up to 200 unsent **Events**, oldest id first. It packs them in that order into messages of up to 64,000 bytes of JSON and at most 50 **Events** (`maxEventsPerMessage`, see [Reports](#reports) for why): `{ venueId, events }`, each **Event** in the form `VenueEvent` encodes to. `EventMessage` in `apps/api/src/events/message.ts` is that contract, and the consumer decodes it. An **Event** larger than a message goes alone, up to the queue's limit of 128 KB. The alarm sends up to 4 messages in one `sendBatch` call, which takes 256 KB at most. Then it sets `sent_at` on those **Events** in one statement: the ids go in as one JSON array, because a Durable Object's SQL takes at most 100 bound values.
- **A long outbox.** If **Events** are left, the alarm sets the next one for now, and that alarm sends the rest with its own CPU. Packing 200 **Events** took 1 to 2 ms in Node, so an alarm stays well inside the 10 ms limit. The **Events** written before #100, since M1, go out this way, 200 an alarm.
- **Failures.** If the queue refuses, nothing is marked sent. The `outbox` row counts the failed sends in a row, and the alarm waits 1 minute, then twice as long each time, up to an hour, as D1 retries do. The first failure also lists the **Venue** in D1's `outboxes_behind`, so cron finds it even if its alarm is lost. A send that breaks in an unexpected way is logged and tried again in an hour, and D1 still catches up in the same alarm.
- **At least once.** If the object stops after the queue accepted a message but before the mark, the next alarm sends the same **Events** again, with the same ids. The consumer gets duplicates anyway, so every **Handler** skips an **Event** it has seen.
- **Cron.** Every 15 minutes, cron reads `outboxes_behind`: up to 20 **Venues**, the least recently woken first. It wakes each one through its `resendEvents` RPC. A `VenueObject` with unsent **Events** marks itself listed and sets its alarm for now. Once the alarm empties the outbox, it takes the **Venue** off the list. One with nothing unsent, or erased, takes itself off at once. D1's migration `0008_outboxes_behind.sql` listed every **Venue** that existed before #100, and the `VenueObject` migration `0018_outbox.sql` marks such an object listed, so cron sends each old backlog once and then stops waking it.
- **Cost.** A run with nothing listed is one D1 read. Each listed **Venue** costs one RPC and one alarm a run, and is woken only until its outbox is empty. Cron never wakes every **Venue**, so it stays a small part of the Durable Object requests and queue operations. See [Cloudflare Free budget](#cloudflare-free-budget).
- **Demo venues** send their **Events** the same way.

What it doesn't cover:

- A **Command** that commits but whose alarm never fires, with no later **Command** and no failed send to list it. The alarm is set inside the transaction, so this needs the platform to lose a set alarm.
- **Events** the queue accepted but dropped before the consumer took them. Queues keep a message for 24 hours on the Free plan, so a consumer down that long loses those messages: cron resends only **Events** the queue never accepted. Replaying the log for this is listed under [Later](#later-not-v1).

### Event catalog (v1)

| Area | Events |
| --- | --- |
| Venue | `VenueCreated`, `DemoVenueCreated`, `VenueSettingsChanged`, `OwnerHandedOver`, `VenueDeleted` |
| Roles and Members | `RoleSaved`, `RoleDeleted`, `MemberInvited`, `InviteRevoked`, `MemberJoined`, `MemberRoleChanged`, `MemberRemoved` |
| Setup | `TableTypeSaved`, `TableTypeArchived`, `TableSaved`, `TableArchived`, `TablesReordered`, `RateRulesChanged`, `SpecialDateSaved`, `SpecialDateRemoved`, `PackageSaved`, `PackageArchived`, `MenuCategorySaved`, `MenuCategoryArchived`, `MenuCategoriesReordered`, `MenuItemSaved`, `MenuItemArchived`, `MenuItemsReordered`, `MenuItemAvailabilityChanged` |
| Floor | `TableReserved`, `TableReservationCleared`, `SessionStarted`, `SessionMoved`, `SessionStopped`, `SessionTimesOverridden` |
| Orders | `OrderAdded`, `OrderVoided`, `OrderOverridden`, `CounterSaleStarted`, `CounterSaleCancelled` |
| Checkout | `DiscountApplied`, `DiscountRemoved`, `LineOverridden`, `BillPaid`, `BalanceOwedCollected`, `BalanceOwedWrittenOff` |
| Corrections | `BillCorrected` |

Each ticket fixes the exact name and fields of its **Events** before they merge.

Every type starts at `.v1`. A merged event version never changes. A breaking change adds `.v2`, and **Handlers** accept both. `apps/api/event-schemas` holds a snapshot of each version's encoded schema, and CI fails when a merged one changes or goes away, the same way it protects merged migrations. See [Releases](./engineering/releases.md#add-an-event-version).

### Events after M2

These are the **Events** a **Venue** writes at the end of M2, the **Board**, and those M3 has added so far. Each one is in the `VenueEvent` union in `packages/domain/src/event.ts`, where its comment gives the details. Every **Command** that changes state writes at least one of them in the same transaction, with `sent_at` null, so the log is complete from the first **Session**. `apps/api/tests/outbox.test.ts` checks this for every `VenueObject` method. See [Testing](#testing).

| Area | Event | Meaning |
| --- | --- | --- |
| Venue | `VenueCreated.v1` | A **User** created a **Venue** before setup asked every **Venue setting**. Kept so old logs still decode. |
| Venue | `VenueCreated.v2` | A **User** created a **Venue** and became its **Owner**, with the starter **Roles** and every **Venue setting** from setup. |
| Venue | `DemoVenueCreated.v1` | The **Venue** that `VenueCreated.v2` created in the same transaction is a **Demo venue**, deleted at `expiresAt`. Its D1 rows set the demo flag and the expiry. See [Demo venues](#demo-venues). |
| Venue | `VenueSettingsChanged.v1` | A **Member** changed **Venue settings**, with each changed setting's value before and after. |
| Venue | `OwnerHandedOver.v1` | The **Owner** made another **Member** the **Owner**, and took a **Role** they picked. |
| Venue | `VenueDeleted.v1` | The **Owner** deleted the **Venue**. Every later **Command** and read is refused as not found. |
| Roles and Members | `RoleSaved.v1` | A **Member** made a **Role** or edited one, with the **Role** before an edit. |
| Roles and Members | `RoleDeleted.v1` | A **Member** deleted a **Role** that no **Member** or pending **Invite** held. |
| Roles and Members | `MemberInvited.v1` | A **Member** invited an email with a **Role**, before #104. Holds the hash of the link's token, never the token. Kept so old logs still decode. |
| Roles and Members | `MemberInvited.v2` | A **Member** invited an email with a **Role**: the hash of the link's token, the token sealed with `INVITE_TOKEN_KEY` (null without the key), and the names of the **Role** and the **Venue**, so the `email` **Handler** can write the email. Never the token in plain text. |
| Roles and Members | `InviteRevoked.v1` | A **Member** revoked a pending **Invite**, so its link stops working. |
| Roles and Members | `MemberJoined.v1` | A **User** accepted an **Invite** and became a **Member** with its **Role**. |
| Roles and Members | `MemberRoleChanged.v1` | A **Member** gave another **Member** a different **Role**. |
| Roles and Members | `MemberRemoved.v1` | A **Member** left, or was removed by a **Member** with `manage-members`. |
| Setup | `TableTypeSaved.v1` | A **Member** added a **Table type** or renamed one. |
| Setup | `TableTypeArchived.v1` | A **Member** archived a **Table type** that no active **Table** used. |
| Setup | `TableSaved.v1` | A **Member** added a **Table**, renamed one, or moved it to another **Table type**. |
| Setup | `TableArchived.v1` | A **Member** archived a **Table** with no running **Session**. |
| Setup | `TablesReordered.v1` | A **Member** put the active **Tables** in a new order, the order the **Board** shows. |
| Setup | `RateRulesChanged.v1` | A **Member** set a **Table type**'s weekly **Time windows** and rates, as a new **Rate rules** version. |
| Setup | `SpecialDateSaved.v1` | A **Member** added or edited a **Special date** of a **Table type**, as a new **Rate rules** version. |
| Setup | `SpecialDateRemoved.v1` | A **Member** removed a **Special date**, so the weekly windows price its date again. |
| Setup | `PackageSaved.v1` | A **Member** added or edited a **Package**. A **Session** copies its terms when it starts. |
| Setup | `PackageArchived.v1` | A **Member** archived a **Package**, so new **Sessions** can't start with it. |
| Setup | `MenuCategorySaved.v1` | A **Member** added a **Menu category**, last in the order, or renamed one. |
| Setup | `MenuCategoryArchived.v1` | A **Member** archived a **Menu category** that no active **Menu item** was in. |
| Setup | `MenuCategoriesReordered.v1` | A **Member** put the active **Menu categories** in a new order. |
| Setup | `MenuItemSaved.v1` | A **Member** added a **Menu item**, available and last in the order, or edited its name, **Menu category** or price. |
| Setup | `MenuItemArchived.v1` | A **Member** archived a **Menu item**, so it can't be ordered. Past **Orders** still name it. |
| Setup | `MenuItemsReordered.v1` | A **Member** put the active **Menu items** in a new order. |
| Setup | `MenuItemAvailabilityChanged.v1` | A **Member** marked a **Menu item** sold out or available again. |
| Floor | `TableReserved.v1` | A **Member** set a **Table**'s Reserved flag, or changed its note. |
| Floor | `TableReservationCleared.v1` | A **Table**'s Reserved flag was cleared, by hand or by a **Session** starting or moving onto it. |
| Floor | `SessionStarted.v1` | A **Member** started an **Open session** or a **Package session** on a Free **Table**. |
| Floor | `SessionMoved.v1` | A **Member** moved a running **Session** to a Free **Table**: one **Segment** ended and the next started. |
| Floor | `SessionStopped.v1` | A **Member** stopped a **Session**, priced its table time, and freed the **Table**. |
| Floor | `SessionTimesOverridden.v1` | A **Member** made an **Override** of a **Session**'s times, with a reason, and repriced it if it had stopped. |
| Orders | `OrderAdded.v1` | A **Member** added an **Order** to a **Bill**, with the **Menu item**'s name and price copied. |
| Orders | `OrderVoided.v1` | A **Member** voided an **Order** of an unpaid **Bill**, with a reason. It stays on the **Bill** and isn't billed. |
| Orders | `OrderOverridden.v1` | A **Member** made an **Override** of an **Order**'s price each and quantity, with a reason, the price copied when it was ordered, and the one it replaced. |
| Orders | `CounterSaleStarted.v1` | A **Member** started a **Counter sale**: a **Bill** with no **Table** or **Session**, with an optional label. |
| Orders | `CounterSaleCancelled.v1` | A **Member** cancelled a **Counter sale** that owed nothing, with no **Orders** or only voided ones. It stays on record. |
| Checkout | `DiscountApplied.v1` | A **Member** gave a discount on an unpaid **Bill**, or changed it, with a reason, and the discount it replaced. |
| Checkout | `DiscountRemoved.v1` | A **Member** took the discount off an unpaid **Bill**, with a reason, and the discount it had. |
| Checkout | `LineOverridden.v1` | A **Member** made an **Override** of a stopped **Session**'s table time, **Package** or **Minimum charge** **Line**, with a reason, the amount Qulo worked out, and the one it replaced. |
| Checkout | `BillPaid.v1` | A **Member** closed a **Bill** before **Receipts** (#103). Kept so old logs still decode, and the `reports` **Handler** still reads it. |
| Checkout | `BillPaid.v2` | A **Member** closed a **Bill**: its **Business day**, the sales split into table time and food and drinks, the discount, service charge, tax, rounding and total, the billed **Orders**, each **Payment** with its method, the change, the **Tip**, and any **Balance owed** or **Write-off**. And its **Receipt**: the token, the **Venue**'s **Receipt** details, its time zone, and the paid **Lines** as the customer reads them. |
| Checkout | `BalanceOwedCollected.v1` | A **Member** recorded a **Payment** for a **Balance owed**: the **Business day** it was paid, the **Bill**, the **Payment method**'s name, the amount and what is still owed. Reports show it as collected that day, not as new sales. |
| Checkout | `BalanceOwedWrittenOff.v1` | A **Member** gave up what was left of a **Balance owed**, with a reason, on the **Business day** of the **Write-off**. |
| Corrections | `BillCorrected.v1` | A **Member** added a **Correction** to a paid **Bill**, with a reason: a refund, an extra **Payment**, a change of **Payment method** or a price fix, with its amount and method names. It carries the **Business day** it counts toward, as the "Corrections count toward" **Venue setting** said, the **Business day** the **Bill** closed on, and the total after it. |

### Handlers

A **Handler** names the **Event** types it wants and, for each **Event** it is given, answers the D1 writes that **Event** makes. It writes nothing itself. Built in #101. The registry in `apps/api/src/events/handlers.ts` runs `reports` (#102), `receipts` (#103), `email` and `cleanup` (#104).

- **Per message.** The consumer decodes the message as `EventMessage`, then pairs each **Event** with every **Handler** that wants it. With no pair, it reads and writes nothing. Otherwise it reads every `handled_events` row for the message's **Events** in one query, with the ids as one JSON array, and skips the pairs it finds.
- **One batch per Handler.** Each **Handler** runs over its unseen **Events** in message order. Its writes for them go in one D1 batch, each **Event**'s `handled_events` row first, so the row and the writes commit together or not at all. A **Handler** that fails on an **Event** still commits the ones before it.
- **Failures stay apart.** When one **Handler** fails, the others still run and commit. The message fails as a whole, so the queue tries it again later, and the next try skips everything that committed. If the batch fails because another delivery of the same **Events** committed first, they count as seen.
- **A cap per Handler.** A **Handler** that does I/O for each **Event**, such as `email`, sets `maxEventsPerMessage`. It takes at most that many of a message's unseen **Events**, and the rest wait for the message's next try, 30 seconds later, after the ones it took commit.
- **Never in order.** **Events** go out in id order, which inside one **Command** can differ from the order they were written. A **Handler** must not depend on that order.
- **One bad message.** The consumer catches every failure per message and calls `retry()` on that message only, so the other messages in the batch are acknowledged.
- **Logs.** Each message writes one line with the **Venue**, the number of **Events**, the pairs handled and skipped, the try and the outcome.

| Handler | Reacts to | Writes |
| --- | --- | --- |
| `reports` | `TableSaved`, `TableArchived`, `SessionStarted`, `SessionMoved`, `SessionStopped`, `SessionTimesOverridden`, `BillPaid`, `BalanceOwedCollected`, `BalanceOwedWrittenOff`, `BillCorrected` | Daily revenue, table usage and item sales per **Business day** in D1, with **Tips**, what was collected or written off of **Balances owed** and the **Corrections** apart from sales. See [Reports](#reports). |
| `receipts` | `BillPaid.v2`, `BalanceOwedCollected`, `BalanceOwedWrittenOff`, `BillCorrected` | A frozen **Receipt** snapshot in D1, under a token that is hard to guess, with each collection, later **Write-off** and **Correction** added to its history. See [Receipts](#receipts). |
| `email` | `MemberInvited.v2` | Only its `handled_events` row. Before that, it claims the invite email in `invite_emails` and sends it through the `Mailer`. Skipped for **Demo venues**. See [Invite emails](#invite-emails). |
| `cleanup` | `VenueDeleted.v1` | Deletes the **Venue**'s `venues`, `memberships`, `roles` and `invites` rows, and lists it in `venue_cleanups`, so cron erases the rest a few rows at a time. See [Deleting a Venue](#deleting-a-venue). |

The **Board** does not go through the queue. The `VenueObject` pushes to WebSockets directly, because queue batching adds seconds.

### Reports

The `reports` **Handler** (#102, `apps/api/src/reports/handler.ts`) builds the **Read models** in D1 per **Venue** and **Business day**, from the **Event** payloads alone. It never asks the `VenueObject`. `readReport` in `apps/api/src/reports/read.ts` reads a range of **Business days** from them, for the report pages: see [The report pages](#the-report-pages). Migration `0010_reports.sql` adds the tables.

- **Revenue** (`report_daily_revenue`, one row per **Business day**). `BillPaid` adds one **Bill** on the day it closed: table time (with the **Package** and **Minimum charge**) and food and drinks after the discount, the discount, service charge, tax and the part of it already inside prices, rounding and total. A **Counter sale**'s **Orders** are food and drinks. Apart from sales it adds the **Tip** and any **Balance owed** or **Write-off** left at close. `BalanceOwedCollected.v1` adds to "collected" and `BalanceOwedWrittenOff.v1` to "written off later", each on the **Business day** its **Event** carries, never to sales. `revenueOfBillPaid` and its siblings in `packages/domain/src/report.ts` say what each **Event** adds.
- **Corrections** (`report_corrections`, one row per **Correction**). `BillCorrected.v1` counts toward the **Business day** it carries, which the "Corrections count toward" **Venue setting** chose when it was made. The report sums refunds, extra **Payments**, **Payments** moved to another method and price fixes apart from sales, and lists each corrected **Bill** with the day it closed, how many **Corrections** and its total after the newest.
- **Item sales** (`report_item_sales`, one row per **Business day** and **Menu item**). From the billed **Orders** in `BillPaid`, at their price in force and before the **Bill**'s discount. Voided **Orders** are never billed, so `OrderAdded.v1` and `OrderVoided.v1` aren't needed. The name is the one the newest **Event** copied.
- **Table usage** (`report_table_usage`, one row per paid **Session** and **Table**). The minutes each paid **Session** played on each **Table**, on the **Business day** its **Bill** closed. A **Session** that moved counts on each **Table** it played on, and once in the day's count of **Sessions**. **Counter sales** have none, and an unpaid **Session** isn't counted. Minutes are the played ones, not the billed ones, with seconds dropped as pricing drops them (P1), and every time is the effective one after **Overrides**.
- **Table names** (`report_tables`). From the newest `TableSaved.v1` or `TableArchived.v1`, so a report names a **Table** without the `VenueObject`.

Every write is safe to repeat and to arrive out of order:

- **Sums only add.** The revenue and item sales rows are sums per **Business day**, upserted with `+`. The consumer commits them in one D1 batch with the **Event**'s `handled_events` row, so a repeat fails on that row before it adds again, and addition doesn't care about order.
- **The rest is keyed.** A **Correction**, a **Segment**, an **Override** and a paid **Session** are rows keyed by ids from their **Events**, written with `ON CONFLICT`, so a repeat changes nothing. A name changes only for a newer **Event** id.
- **Table usage joins Events that come in any order.** A **Session**'s **Segments** come from `SessionStarted.v1`, `SessionMoved.v1` and `SessionStopped.v1`, its fixed times from `SessionTimesOverridden.v1`, and its **Business day** from `BillPaid`. Each of them stores its part in `report_segments`, `report_time_overrides` or `report_paid_sessions`, then deletes the **Session**'s usage and works it out again in SQL from every part stored so far, in the same batch, as `effectiveTimes` does: the newest **Override** of each time wins, a move is the start of the next **Segment**, and a stop is the end of the last. Usage is written only once every **Segment** has a start and an end and the **Bill** is paid, so the last **Event** to arrive writes it, whichever it is. D1 runs one batch at a time, so two deliveries never both miss a part.
- **Shape.** Sums per day keep a range cheap to read: a month of revenue is 31 rows, where one row per **Bill** would be thousands. Table usage stays one row per **Session** and **Table**, because a late **Event** must be able to replace a **Session**'s minutes, which a sum can't take back.
- **Old Events.** The **Events** M2 and M3 wrote have the same versions, so they build the same **Read models** when they arrive. It wants `BillPaid.v1` and `BillPaid.v2` alike: v2 only adds the **Receipt**. Those sent before #102 were acknowledged with no **Handler** to run, so they come again only with the replay listed under [Later](#later-not-v1).

What it costs, for a busy night of about 120 **Sessions** and 50 **Counter sales**:

- **D1 writes.** Each **Event** it wants writes its `handled_events` row and a few rows of its own: about 4 for a **Session**'s start, move or stop, and about 10 for a paid **Bill** with 3 **Menu items**, counting index entries. That is about 3,000 rows a **Venue** a night, 3% of the 100,000 a day.
- **D1 reads.** Working out a **Session**'s usage reads its **Segments**, their **Overrides** and its paid **Bill**: about 10 rows, 3 to 4 times a **Session**. A report of one day reads about one row per paid **Session** and **Table**, **Menu item**, **Correction** and **Table** name: a few hundred. A month reads a few thousand.
- **CPU.** The **Handler** only builds statements from the payload, with no pricing.

How big one consumer call gets (checked on 12 December 2026 against Cloudflare's [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) and [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)):

- **Queries.** A Free Worker invocation may make 50 D1 queries, and a `db.batch()` counts as one, whatever it holds. A consumer call of 5 messages makes at most one read and one batch per **Handler** for each, and a write when it fails: far inside 50 even with all four **Handlers**.
- **Statements.** D1 sets no count of statements per batch, only limits per statement (100 bound values, 100 KB of SQL) and 30 seconds for the whole batch. The `reports` **Handler** answers at most 5 statements per **Event** (`maxStatementsPerEvent`), whatever the payload holds: a **Bill**'s **Orders** and an **Override**'s changes go into one statement each as a JSON value read with `json_each`. With the `handled_events` row, a message of at most 50 **Events** makes a batch of at most 300 statements. `tests/reports.test.ts` checks both with a **Bill** of 200 **Menu items** and an **Override** of 100 changes.
- **CPU.** A Free invocation gets 10 ms. In Node, decoding 50 **Events** and building their 300 statements takes about 0.5 ms, so a call of 5 full messages stays near 3 ms. Before the cap, a 64 KB message could hold 200 small **Events** and 1,000 statements, about 2 ms a message and 10 ms a call. D1 runs the statements itself, not in the Worker's CPU.
- **The trade-off.** Capping a message at 50 **Events** costs queue operations only when more than 50 **Events** wait for one alarm: a backlog, a setup with many **Tables**, or a catch-up after the queue refused. The alarm still sends up to 200 **Events** in its 4 messages, so the cap adds messages but no alarms. A busy night's alarms each carry a handful of **Events**, so it sends the same number of messages as before.

### The report pages

`GET /api/venues/:venueId/reports?from=&to=` answers a report of one **Business day** or a range, and `/venues/:venueId/reports` shows it. Built in #105, in `apps/api/src/reports/http.ts`.

- **Who.** The **Venue** id comes from the **User**'s own membership in D1: a non-**Member** gets the same 404 as a **Venue** that doesn't exist. Today's **Business day** alone needs `view-today-report` or `view-all-reports`; any other day, or a range, needs `view-all-reports`. `viewReport` in `packages/domain/src/report.ts` picks the `can()` action from the days and today. The Cashier starter **Role** holds `view-today-report`.
- **Today.** Only the `VenueObject` knows today, from the **Venue**'s time zone and cutoff, so the Worker asks it with `readReportDays`: one small RPC that loads the settings, checks `can()` again from its own **Roles**, and answers today, the days and the "Corrections count toward" setting. It reads no report and writes nothing. Without days, the report is today's. The Worker then checks `can()` with the days too, and reads D1.
- **Days.** `from` and `to` are dates; `to` defaults to `from` and `from` to `to`. `reportDays` lists them, at most 31 (`maxReportDays`), and refuses a range that ends before it starts or a day that isn't on the calendar with `ReportRangeInvalid`, before anything asks the `VenueObject`.
- **What it reads.** Five queries at once, whatever the range: revenue (one row a day), each **Correction** joined to its **Receipt**'s token, paid **Sessions** and minutes per day, usage per **Table**, and sales per **Menu item**. The Worker fills in a quiet day with zeros and adds the days up into the total, with `addRevenue` and `addCorrectionTotals`.
- **What it shows.** Revenue split into table time and food and drinks, after the discount, then the discount, service charge, tax and total. **Tips**, **Balances owed** left at close, collections, and **Write-offs** at checkout and later stand apart from sales. The **Corrections** that count toward the days, apart from sales, and the **Bills** they corrected, each marked, with how many and its total after the newest, and a link to its **Receipt**. The page says which **Business day** **Corrections** count toward, as the setting says now; each **Correction** keeps the day the setting chose when it was made. Hours played and **Sessions** per **Table**, and the best-selling **Menu items** by quantity, then amount. A range shows a table per day with its total row first.
- **Lag.** The page says the report can lag a few seconds behind the **Board**, and Refresh reads it again.

What it costs, for a month of a busy **Venue**: 31 days of 170 **Bills**, 120 paid **Sessions** on 20 **Tables**, 80 **Menu items** sold and 5 **Corrections** a day.

- **D1 reads.** About 10,000 rows: 31 of revenue, 155 **Corrections**, two passes over 3,720 rows of table usage, and 2,480 rows of item sales. That is 0.2% of the 5 million a day, so a **Venue** may open about 500 such months a day. A day's report reads about 300 rows.
- **CPU.** In Node, `readReport` took about 1.2 ms of its own work for that month, after 3.2 ms in SQLite, which D1 runs outside the Worker. A day took under 1 ms with its queries. Decoding stays small, because D1 sums the rows: the Worker decodes at most 31 rows of revenue, one per **Correction**, **Table** and **Menu item**.
- **Requests.** One D1 round of 5 queries and one `VenueObject` RPC a report, inside the 50 subrequests a Free invocation may make.

### Receipts

The `receipts` **Handler** (#103, `apps/api/src/receipts/handler.ts`) stores each paid **Bill**'s **Receipt** in D1, from the **Event** payloads alone. Anyone with the link reads it, without signing in: the owner decided that a **Receipt** is a public link with a token that is hard to guess and no expiry ([ADR 0012](./adr/0012-a-receipt-is-a-public-link.md)). Migration `0011_receipts.sql` adds the tables.

- **The token.** Pay Bill makes 16 random bytes, 128 bits, with `SecureRandom` and keeps them as 22 base64url characters in `bills.receipt_token` (`VenueObject` migration `0019_receipt_tokens.sql`), in the same transaction as the rest of the close. `BillPaid.v2` carries it, so the same **Bill** always has the same token, however often the **Event** comes. The paid **Bill** answers it at once as `paid.receiptToken`, so the tablet shows the link before the **Receipt** arrives. A **Bill** paid before #103 has none.
- **The snapshot** (`receipts`, one row per **Bill**). `BillPaid.v2` carries what the **Receipt** needs, so the **Handler** never asks the `VenueObject`: the **Venue**'s **Receipt** details when it closed (`receiptVenueOf`: the **Receipt** name, or the **Venue**'s name without one, the address, tax ID and footer note), its time zone, and the paid **Lines** as `receiptLinesOf` turns them into `ReceiptLine`s. `receiptSnapshotOf` adds the time it was paid, the **Business day**, the total, each **Payment**'s method and amount, the change, the **Tip**, and the amount of any **Balance owed** or **Write-off**. It is written once, with `ON CONFLICT DO NOTHING`, and never changes, so a later change of **Venue settings** never changes a **Receipt**.
- **The history** (`receipt_history`, one row per **Event**). `BalanceOwedCollected.v1`, `BalanceOwedWrittenOff.v1` and `BillCorrected.v1` each add an entry, as `receiptEntryOf…` in `packages/domain/src/receipt.ts` makes it: a collection with what is left, a **Write-off** of the rest, or a **Correction** with its amount, method names and the corrected total. Rows are keyed by the **Venue**, the **Bill** and the **Event** id, not the token, so an entry that arrives before its `BillPaid.v2` still joins its **Receipt**, and a repeat changes nothing. The **Event** id is a UUIDv7, so it orders them.
- **What it leaves out.** A **Receipt** shows only its own **Bill**. It names no **Member**, carries no ids, and leaves out the customer's name and note on a **Balance owed** and the reason for a **Write-off**, **Override** or **Correction**: those are for the **Venue**, and anyone with the link can read the page. The **Venue**'s **Receipt** details are what it chose to print.
- **Read** `GET /api/receipts/:token` needs no auth session. It reads the `receipts` row by its token, joined to `venues`, then the history, oldest first. A token that isn't 22 base64url characters, an unknown one, one whose **Receipt** hasn't arrived yet and one whose **Venue** was deleted all answer the same 404, `ReceiptNotFound`, with no hint which.
- **The page.** `/receipts/:token` in the web app shows the **Receipt** without signing in, with `noindex` and `no-referrer`. Its print styles fit a 58 or 80 mm receipt printer and A4: black on white, at most 80 mm wide, with the buttons hidden. Until the **Receipt** arrives, the page says it is on its way and offers Check again. It doesn't poll, so a link opened too early costs one request a press. The paid **Bill** in the app shows the link and a QR code, made in the browser with `uqr`.
- **Old Events.** `BillPaid.v1` carries no token, so the `receipts` **Handler** doesn't want it, and a **Bill** paid before #103 has no **Receipt**. Its later collections and **Corrections** still write history rows that no **Receipt** reads. The `reports` **Handler** reads both versions.

What it costs, for a busy night of about 170 paid **Bills**:

- **D1 writes.** Each **Event** it wants writes one row of its own, plus one index entry for a snapshot, and its `handled_events` row: about 500 rows a **Venue** a night.
- **D1 reads.** Opening a **Receipt** reads its row, its **Venue**'s and one row per history entry: a handful. A **Venue** whose customers open every **Receipt** twice reads about 1,500 rows a night.
- **Statements.** One per **Event** (`maxStatementsPerEvent` allows 5), whatever the **Bill** holds: the snapshot goes in as one JSON value. `tests/receipts.test.ts` checks this with a **Bill** of 200 **Lines**, and a message of 50 of them.
- **The Event.** `BillPaid.v2` carries the **Lines** next to what `BillPaid.v1` had, about 90 bytes a **Line**. A **Bill** of 200 **Orders** with 40-character names comes to about 60 KB, so a very large **Bill** may go in a message of its own, up to the queue's 128 KB.
- **CPU.** The **Handler** only encodes the payload. Reading a **Receipt** decodes one snapshot.

### Invite emails

The `email` **Handler** (#104, `apps/api/src/email/handler.ts`) emails an **Invite**'s link. Before #104 the Worker sent it in the Invite Member request. Migration `0012_email_and_cleanup.sql` adds `invite_emails`.

- **The sealed token.** The Worker makes the **Invite**'s token and seals it with AES-GCM (`apps/api/src/venue/invite-seal.ts`). The key comes from the `INVITE_TOKEN_KEY` secret through HKDF, and the **Venue**'s id is bound as additional data, so a sealed token opens only for its own **Venue**. The `VenueObject` writes the sealed token into `MemberInvited.v2`. D1's `invites` keeps only the hash, as before. So neither the **Event** log nor D1 holds the token in plain text.
- **What the email says.** `MemberInvited.v2` carries the names of the **Venue** and the **Role**. The **Handler** reads the inviter's name, or else email, from D1's `users` when it sends, so the **Event** log keeps no more personal data. For a deleted account it writes "A Member of" the **Venue**.
- **Claim, then send.** An email can't share a D1 batch with its `handled_events` row. So the **Handler** reads what it needs in one D1 query, claims the email with a row in `invite_emails`, then sends it with Resend's `Idempotency-Key` header set to `invite/<Event id>`. The consumer commits the `handled_events` row after that.
  - A try that stops after the claim, before or after the send, leaves the claim. The next try sends again with the same key, and Resend sends one email, because it keeps a key for 24 hours.
  - A try more than 23 hours after the claim sends nothing, because Resend may have forgotten the key by then. We err on a missed email over a second one: the inviter can still copy the link.
  - If Resend is down or refuses, the message fails, and the queue tries it again.
- **What it skips.** A **Demo venue**, a deleted **Venue**, an **Invite** already revoked, accepted or expired, an **Event** without a sealed token, a Worker without `RESEND_API_KEY`, and a token the key can't open, such as one sealed under an older key. Each writes a log line with the reason.
- **The daily limit.** 20 invite emails a UTC day for all **Venues**, counted from the claims in `invite_emails`. Past it, the **Handler** sends nothing, and the inviter copies the link.
- **Per message.** Each **Invite** costs up to two D1 queries and a call to Resend, so the **Handler** takes at most 2 from a message (`maxEventsPerMessage`). A consumer call of 5 messages then stays inside the 50 D1 queries a Free invocation may make. The rest wait 30 seconds for the next try. A message holds one **Venue**'s **Commands** of about 10 seconds, so more than 2 **Invites** in it is rare.
- **What the inviter sees.** Invite Member answers the link and `email`: `sending` when the Worker has Resend and the key and today's limit isn't reached, `not-set-up` without them, and `limited` past the limit. The Members page shows the link every time, so the inviter can copy it.
- **Old Events.** `MemberInvited.v1` has no sealed token, and the Worker emailed its link when it was written, so the **Handler** doesn't want it.

### Dead letters

Cloudflare never drains a dead-letter queue, so its consumer stores each message in D1's `failed_messages`. Built in #101. The runbook is [Dead letters](./engineering/dead-letters.md).

- **Failed tries.** Each failed try upserts the message's row: the body, what it says about itself (its **Venue**, how many **Events**, their types, the first and last **Event** id), the tries, the last error, and the first and last failure. A message that works on a later try deletes its row.
- **The key.** A row's id is the SHA-256 of the body's JSON, as hex. The queue's message id isn't documented to survive the move to the dead-letter queue, but the body is the same.
- **Dead.** The dead-letter consumer sets `dead_at`, and keeps the tries and error the consumer recorded. With none, such as when D1 was down for every try, they stay null. If D1 can't take it, the dead-letter queue tries again every hour, 5 times.
- **The operator page.** `/operator/dead-letters` lists the 50 newest dead letters through the partial index `failed_messages_dead`. Only an **Operator** opens it: everyone else gets 404 ([ADR 0011](./adr/0011-operator-pages-are-a-platform-check.md)).
- **Replay.** Replay marks the row replayed, with who and when, only if it isn't already, then sends the body to `qulo-events`. If the queue refuses, it takes the mark off and answers 503. Two presses never send it twice. The **Handlers** skip the **Events** they handled, so a replay changes only what never committed. A replayed message that fails every try again is dead again, and its mark clears.

## Data model

### D1 (shared)

| Table | Holds |
| --- | --- |
| `users` | id, email, name, Google subject, created at, and when the account was deleted. A deleted account keeps only its id: see [Deleting an account](#deleting-an-account). Every read skips it. A **Demo venue**'s temporary visitor also has an expiry, when cron deletes the row: see [Demo venues](#demo-venues). |
| `auth_sessions` | hashed token, user, expires at |
| `magic_links` | hashed token, email, expires at (15 minutes), used at. Deleting an account erases the email and marks its links used, and keeps the rows so the daily count of sign-in emails holds. |
| `venues` | id, name, owner, the id of the **Event** that last set the owner, demo flag, expires at (demo only), created at, and when it was deleted. Only a newer `OwnerHandedOver` moves the owner. Every read skips a deleted **Venue** until the `cleanup` **Handler** deletes the row. |
| `roles` | venue, id, name, **Permissions**, and the id of the **Event** that last saved it. A copy of the `VenueObject`'s `roles`. A `RoleSaved` changes the row only if it is newer than that **Event**, so a late repeat never undoes a later edit. |
| `memberships` | venue, user, role id, the id of the **Event** that last wrote it, and when the **Member** was removed. A copy of the `VenueObject`'s `members`. Only a newer **Event** changes a row, so a late repeat never undoes a later change. A removed **Member** keeps a row with `removed_at` set, so a late older **Event** can't bring them back, and every read skips it. |
| `invites` | venue, id, email, role id, hashed token, expires at, revoked at, accepted at. A copy of the `VenueObject`'s `invites`, used to find the **Venue** of an **Invite** link. The `VenueObject` decides if an **Invite** can be used. |
| `receipts` | token, venue, **Bill**, paid at, and the **Receipt**'s snapshot as JSON. One per **Bill**, and never changed. See [Receipts](#receipts). |
| `receipt_history` | venue, **Bill**, **Event** id, and the entry as JSON: each collection and later **Write-off** of its **Balance owed**, and each **Correction**. |
| `report_daily_revenue`, `report_item_sales`, `report_corrections`, `report_table_usage` | **Read models** per **Venue** and **Business day**: revenue and item sales as sums per day, each **Correction**, and the minutes each paid **Session** played on each **Table**. See [Reports](#reports). |
| `report_segments`, `report_time_overrides`, `report_paid_sessions`, `report_tables` | What the `reports` **Handler** keeps to work out table usage from **Events** that come in any order: each **Segment**'s recorded times, each **Override** of them and each paid **Session**'s **Business day**. And each **Table**'s newest name. |
| `invite_emails` | **Event** id, venue, claimed at. Each invite email the `email` **Handler** claimed before it called Resend, so a retry sends with the same idempotency key. Today's rows count against the daily limit. No email or token. See [Invite emails](#invite-emails). |
| `venue_cleanups` | venue, deleted at, swept at. The deleted **Venues** whose D1 rows cron is still erasing. See [Deleting a Venue](#deleting-a-venue). |
| `handled_events` | event id, handler, when. Each **Handler** writes its row in the same batch as its own writes, so it is safe to repeat. Keyed by the **Event** first, so one query finds every **Handler**'s rows for a message. |
| `failed_messages` | Queue messages that failed: the body, what it carries, the tries, the last error, the first and last failure, when it was dead-lettered and when and by whom it was replayed. Keyed by the SHA-256 of the body. See [Dead letters](#dead-letters). |
| `outboxes_behind` | venue, when its oldest unsent **Event** was written, and when cron last woke it. The **Venues** whose outbox may hold old unsent **Events**: cron wakes only these. A `VenueObject` lists itself when the queue refuses a send, and takes itself off once its outbox is empty. See [Sending Events](#sending-events). |

Every query on venue data in D1 is scoped by a `venue_id` that comes from a checked membership, never from the request body.

### VenueObject SQLite (one per venue)

| Table | Holds |
| --- | --- |
| `venue` | one row: the **Venue**'s id, name, **Owner**, demo flag, created at, when it was deleted, and for a **Demo venue** when cron deletes it |
| `settings` | every **Venue setting**, one row each with a JSON value: see [the list in the product doc](./product.md#venue-settings) |
| `roles`, `members`, `invites` | custom **Roles** and their **Permissions**, **Members** and pending **Invites** |
| `table_types` | name, and when it was archived |
| `rate_rules` | each Table type's Rate rules, one row per version: the weekly Time windows and the Special dates as JSON, and when the version was saved. A save adds a version and never changes an older one. The current Rate rules are the highest version. A Table type with no row has no Rate rules yet, and no Session can start on its Tables. See [Rate rules](#rate-rules). |
| `packages` | name, **Table type**, minutes, price, the hourly rate after the **Package**, and when it was archived |
| `tables` | name, **Table type**, its place in the **Board**'s order, and when it was archived. The Reserved flag: when it was set, and its optional note, both null when the **Table** isn't Reserved. |
| `menu_categories`, `menu_items` | each **Menu category**'s name, its place in the Menu's order, and when it was archived. Each **Menu item**'s name, **Menu category**, price in whole rupiah, available flag, place in the order, and when it was archived. See [The Menu](#the-menu). |
| `sessions` | kind (open or package), the **Package**'s id, name and terms for a **Package session**, started at and by, stopped at and by. At the stop: the pricing settings then, the minutes played and billed, and the table time. A stopped **Session** with no paid **Bill** is awaiting payment. See [Sessions and the Board](#sessions-and-the-board). |
| `segments` | session, its place in the **Session**, **Table**, the **Table**'s **Table type** and that type's **Rate rules** version when it started, started at, ended at. A **Table** has at most one running **Segment**, enforced by a unique partial index. |
| `bills` | one row per **Bill**: its **Session**, unique, or null for a **Counter sale**, when it opened, and when and by whom it was closed, with its **Business day**, the change given and the **Tip**, all null until it closes. A partial index holds the unpaid **Bills** of **Sessions**, for "Awaiting payment". A paid **Bill** keeps its **Receipt** token, null for one paid before #103. A **Counter sale** also keeps its optional label, and when and by whom it was cancelled. The discount in force, as given: a percentage in basis points or an amount in rupiah, its reason, and when and by whom it was given, all null without one. See [Orders](#orders), [Counter sales](#counter-sales) and [Discounts](#discounts). |
| `orders` | the **Bill**, the **Menu item**, its name and price copied when the **Order** was added, quantity, note, added at and by, and voided at, by and why. See [Orders](#orders). |
| `bill_lines` | bill, position, kind, amount, and the whole **Line** as JSON, as the **Bill** showed it when it closed. They never change once a **Bill** is paid: **Corrections** go in `corrections`. See [Paying a Bill](#paying-a-bill). |
| `payments` | bill, the **Payment method**'s name copied, amount, when and by whom |
| `balances_owed` | bill, unique, customer name, optional note, the amount left when the **Bill** closed, when and by whom, and when it was settled: collected in full or written off. A partial index holds the open ones. See [Collecting a Balance owed](#collecting-a-balance-owed). |
| `balance_owed_collections` | each **Payment** for a **Balance owed**: the **Payment method**'s name copied, amount, the **Business day** it was paid, when and by whom |
| `write_offs` | bill, amount, reason, when and by whom. A **Write-off** of what was left of a **Balance owed** also names it and its own **Business day**. |
| `corrections` | each **Correction** of a paid **Bill**: its kind, the **Payment method**'s name copied, the one it replaced for a change of **Payment method**, the **Payment** it names, the amount (signed for a price fix), the reason, the **Business day** it counts toward, when and by whom. A row is never changed or deleted. See [Correcting a paid Bill](#correcting-a-paid-bill). |
| `session_time_overrides` | each time an **Override** of a **Session**'s times replaced: the `SessionTimesOverridden.v1` **Event** that made it, the **Segment** and edge (start or end), the time in force before and the new one, the reason, who and when. The recorded times in `sessions` and `segments` never change. See [Overrides of a Session's times](#overrides-of-a-sessions-times). |
| `order_overrides` | each **Override** of an **Order**: the `OrderOverridden.v1` **Event** that made it, the **Order** and its **Bill**, the price each and quantity before and after, the reason, who and when. The copied price in `orders` never changes. See [Overrides of Lines and Orders](#overrides-of-lines-and-orders). |
| `line_overrides` | each **Override** of a **Line**: the `LineOverridden.v1` **Event** that made it, the **Bill** and its **Session**, the **Line** (table time with its **Segment**, the **Package** or the **Minimum charge**), the amount Qulo worked out, the one before and the new one, the reason, who and when. See [Overrides of Lines and Orders](#overrides-of-lines-and-orders). |
| `events` | the append-only event log and outbox, with a `sent_at` column, set when the queue accepted the **Event** |
| `outbox` | one row: the failed sends in a row, for the backoff, and whether D1's `outboxes_behind` lists the **Venue**. See [Sending Events](#sending-events). |
| `d1_behind` | **Events** whose D1 rows aren't written yet, with a count of attempts. The alarm writes them and deletes the row. An **Event** with no D1 rows, such as `VenueSettingsChanged`, never gets a row. |
| `migrations` | which schema migrations have run in this object |

Every timestamp in D1 and in the `VenueObject` is stored in UTC. Local time, from the **Venue**'s time zone setting, is used only to split **Time windows**, find the **Business day** and show times.

Schema migrations live in `apps/api/venue-migrations` and run when a `VenueObject` starts, before it handles its first **Command**. Alchemy's `SqlMigrations` reads them when the Worker is built, carries them in its bundle, and records each one in the `migrations` table. Like events, merged migrations are append-only.

Removing a **Table** or a **Table type** archives it: its row stays, with `archived_at` set, so past **Sessions** still name it, and the **Board** and the pickers skip it. A **Table type** that an active **Table** uses can't be archived. A **Table** with a running **Session** can't be archived or moved to another **Table type**. Names are unique among the active **Tables**, and among the active **Table types**, compared without case after trimming, so an archived one's name is free again. **Tables** have one order in the **Venue**: a new one goes last, and Reorder Tables sends every active **Table** in its new place, so a list read before someone else's change is refused instead of guessed at. Only the `VenueObject` reads **Table types** and **Tables**, so they have no D1 copy and their **Events** never wait in `d1_behind`.

A **Package session** copies its **Package**'s terms (`PackageTerms`: **Table type**, minutes, price and hourly rate) when it starts, so editing or archiving a **Package** never changes a running or past **Session**. Archiving a **Package** sets `archived_at`, and the start-**Session** picker skips it. A **Package**'s name is unique among the active **Packages** of its **Table type**, compared without case after trimming. A **Package** of an archived **Table type** is hidden with it. Only the `VenueObject` reads **Packages**, so they have no D1 copy, and their **Events** never wait in `d1_behind`. Changing them needs the `manage-rates` **Permission**.

The **Owner** is built in, so it has no row in either `roles` table. A **Member** whose Role id is `owner` is the **Owner**. Handing over the **Owner** **Role** changes two `members` rows and the `venue` row in one transaction, so a **Venue** always has exactly one **Owner**. A **Member** who leaves or is removed loses their `members` row, so the `VenueObject` refuses their next **Command**, and the D1 copy hides the **Venue** from them as soon as it catches up. `MemberRemoved` covers both: when its actor is the **Member**, they left. A **Role**'s name is unique in its **Venue**, compared without case after trimming, and no **Role** may take the name Owner. A change to a **Role**'s **Permissions** applies to its **Members** from their next request, because the `VenueObject` reads the actor's **Role** from its own tables for every **Command**.

### The Menu

The Menu page reads the Menu: every active **Menu category** in the **Venue**'s order, and every active **Menu item** in one order across the **Venue**, which each **Menu category** shows its items in. Any **Member** can read it, through the `ViewMenu` action of `can()`, because adding **Orders** needs it. Save, archive and reorder of **Menu categories** and **Menu items** need `manage-menu`. Marking a **Menu item** sold out or available needs `set-menu-availability`, which the Cashier starter **Role** holds. The Worker checks `can()` against the D1 copy, and the `VenueObject` checks it again against its own tables. Each change is one **Command** that writes its rows and one **Event** in one transaction, and a change that changes nothing writes neither.

Names are unique among the active **Menu categories**, and among the active **Menu items** of the whole **Venue**, whatever their **Menu category**, compared without case after trimming. A new **Menu category** or **Menu item** goes last in the order, and a **Menu item** moved to another **Menu category** goes last there. Reorder sends every active **Menu category**, or every active **Menu item**, in its new place, so a list read before someone else's change is refused instead of guessed at. Removing archives: the row stays, with `archived_at` set, so past **Orders** still name their **Menu items**. A **Menu category** with active **Menu items** can't be archived, and the refusal names them. Availability is set apart from Save, so a **Member** with only `manage-menu` never marks a **Menu item** sold out, and an edit keeps a sold-out **Menu item** sold out. A new **Venue** starts with no Menu: setup doesn't ask for one.

An **Order** copies its **Menu item**'s name and price when it is added, so editing or archiving a **Menu item** never changes an **Order**. See [Orders](#orders). Only the `VenueObject` reads the Menu, so it has no D1 copy and its **Events** never wait in `d1_behind`. The **Board** doesn't show the Menu, so a Menu change pushes nothing to the tablets: the **Order** picker reads the Menu when it opens.

### Rate rules

A **Member** with `manage-rates` sets each **Table type**'s weekly **Time windows** and its **Special dates** on the Rates page. The `VenueObject` checks the whole set with `validateRateRules` from `packages/domain` before it saves: the week, and every **Special date**, must give every minute exactly one rate. A refusal names each gap and overlap in plain words, such as "No rate every day from 06:00 to 10:00." Checking a full week of 50 windows and 100 **Special dates** takes well under a millisecond, inside the 10 ms CPU limit.

Each save adds a version to `rate_rules`, from 1, with the server time it was saved, and writes `RateRulesChanged.v1`, `SpecialDateSaved.v1` or `SpecialDateRemoved.v1` with that version. Older versions stay, so a change never reprices a stopped **Session**. Each **Segment** records the version of its **Table type**'s Rate rules in force when it started, and is priced by that version, so a rate change during play doesn't surprise the group at checkout. A **Table type** has at most one **Special date** per date.

Setup gives each **Table type** one rate for the whole week, Rp30,000 an hour suggested. A **Table type** added later on the Tables page gets its rate in the same form, from a **Member** who also holds `manage-rates`. Without one it has no Rate rules until someone sets them. Rate rules have no D1 copy ([ADR 0007](./adr/0007-venue-object-writes-its-d1-rows.md)).

### Sessions and the Board

The **Board** is the **Venue**'s main page. Any **Member** can read it. Start Session needs `start-sessions`, Move Session needs `move-sessions`, Stop Session needs `stop-sessions`, Override Session Times needs `override-session-times`, and Reserve Table and Clear Reservation need `reserve-tables`: the Worker checks `can()` against the D1 copy, and the `VenueObject` checks it again against its own tables.

- **Start Session** takes a **Table**, and a **Package** for a **Package session**. In one transaction the `VenueObject` checks that the **Table** is active and Free, that its **Table type** has **Rate rules**, and that the **Package** is active and of that **Table type**. An archived or unknown **Package** is refused with `PackageNotFound` (404), and a **Package** of another **Table type** with `PackageNotForTableType` (409). It writes the **Session**, with the **Package**'s id, name and `PackageTerms` copied into `sessions.package`, its first **Segment** with the current **Rate rules** version, the **Session**'s **Bill**, and `SessionStarted.v1`. Editing or archiving the **Package** later never changes the **Session**. Commands run one at a time, so a second start on the same **Table** is refused with `TableAlreadyPlaying` (409). The unique index on running **Segments** backs this up. On a Reserved **Table**, the same transaction clears the flag and writes `TableReservationCleared.v1` after `SessionStarted.v1`, with the same correlation id.
- **Move Session** takes a running **Session** and a **Table**. In one transaction the `VenueObject` checks that the **Session** is running, that the **Table** isn't the one it plays on (`AlreadyOnTable`, 409), that the **Table** is active (`TableNotFound`, 404) and Free (`TableAlreadyPlaying`, 409), and that its **Table type** has **Rate rules** (`NoRateRules`, 409). Under the "same **Table type** only" **Venue setting**, a **Package session** can't change **Table type** (`PackageStaysOnTableType`, 409, naming the **Table type** it must stay on). It ends the running **Segment** and adds the next `position` on the new **Table**, both at the same server instant, with the new **Table type**'s **Rate rules** version in force then, and writes `SessionMoved.v1`. Commands run one at a time, so of two moves to one **Table** the second is refused, and the unique index on running **Segments** backs this up. On a Reserved **Table**, the same transaction clears the flag through `clearReservation` and writes `TableReservationCleared.v1` after `SessionMoved.v1`.
- **Stop Session** takes a running **Session**. It ends the last **Segment** and prices the table time with `priceTableTime` from `packages/domain`: each **Segment** by its own **Rate rules** version, with the **Venue**'s pricing settings at the stop. It stores those settings, the minutes and the table time on the **Session** and writes `SessionStopped.v1`. The stored settings and versions reproduce the price exactly, so the **Bill** builds on them: see [Showing a Bill](#showing-a-bill). The **Session** is then awaiting payment and its **Table** is Free.
- **Reserve Table** takes an active **Table**, Free, Playing or Time's up, and an optional note of up to 40 characters, trimmed. It sets the flag and writes `TableReserved.v1`. On a **Table** already Reserved it changes the note, keeps the time the flag was first set, and the **Event** carries the `previous` note. The same note again writes nothing. A Playing **Table** may be Reserved for after its **Session**, and stopping the **Session** keeps the flag.
- **Clear Reservation** takes an active **Table**, clears its flag and writes `TableReservationCleared.v1`. A **Table** that isn't Reserved stays as it is, and nothing is written. Every clear goes through `clearReservation` in `reservation-commands.ts`, so Move a **Session** (#61) onto a Reserved **Table** clears it the same way.
- **Read Board** returns every active **Table** in the **Venue**'s order with its **Table status** and its Reserved flag, each running **Session**'s minutes and an estimate of its table time so far from the same engine, the active **Packages** for the start picker, and the 10 newest **Sessions** awaiting payment, with a flag when there are more. A **Package session** also carries its **Package**'s name and minutes, when it runs out, when the **Board** warns, and its phase at the **Board**'s `now`: counting, warning or Time's up. The **Package** runs out by `packageRunsOutAt`, with whole minutes as pricing counts them (P1), so Time's up comes at the same minute that overtime starts. The warning starts the "warn before time is up" **Venue setting**'s minutes before, and 0 means no warning. From Time's up, the **Table status** is Time's up. When the **Package** ends at a move to another **Table type**, it runs out at the move, and `endedAtMove` says so. The move picker reads the "move to another **Table type**" **Venue setting** from the **Board**'s pricing settings, so it offers only the **Tables** a **Package session** may move to. Qulo never stops the **Session**: a person does. The Reserved flags come from a partial index of the Reserved **Tables**, so they add about one row read per Reserved **Table**. The **Board** also carries what prices the running **Sessions**: the **Venue**'s pricing settings, each **Segment**, and every **Rate rules** version they use. Every time on it is the effective one, after any **Override**, and `timesOverridden` marks a running **Session** or a **Session** awaiting payment whose times were fixed. Each of them also carries `ordersTotal`, what its **Orders** that aren't voided cost: see [Orders](#orders). The **Board** also lists the 10 newest open **Counter sales**, with a flag when there are more: see [Counter sales](#counter-sales). It comes from the `VenueObject`'s memory. See [The live Board](#the-live-board).

`SessionStarted.v1` carries `sessionId`, `segmentId`, `tableId`, `tableTypeId`, `rateRulesVersion` and `session`: `{ kind: "open" }` or a **Package session** with its **Package**'s id, name and terms. `SessionMoved.v1` carries `sessionId`, the ended `endedSegmentId` and its `fromTableId`, and the new `segmentId`, `tableId`, `tableTypeId` and `rateRulesVersion`. Its `occurredAt` is both the end of one **Segment** and the start of the next. `SessionStopped.v1` carries `sessionId`, the ended `segmentId`, `tableId`, `minutes`, `billedMinutes`, `tableTime` and the pricing `settings`. `TableReserved.v1` carries `tableId`, `note` and `previous`: the note before, or null when the **Table** wasn't Reserved. `TableReservationCleared.v1` carries `tableId`, the `note` it had, and `sessionId`: the **Session** that cleared it by starting or moving there, or null when a **Member** cleared it by hand. `SessionTimesOverridden.v1` carries `sessionId`, the `reason`, `changes` (each with `segmentId`, `edge`, the `previous` time in force and the new time `at`) and `repriced`: a stopped **Session**'s new `minutes`, `billedMinutes`, `tableTime` and pricing `settings`, or null while it runs. None of these has D1 rows. When a **Session** stops, the priced table time has one table time **Line** per **Segment**, each with its **Table**'s name.

### Orders

Every **Session** has exactly one **Bill**, and its **Orders** belong to the **Bill**, not the **Session**, so a **Counter sale** (#80) is a **Bill** with no **Session** and the same **Orders**. Start Session writes the `bills` row in its transaction. `SessionStarted.v1` is merged, so the **Bill** has no **Event** of its own: its id is in every `OrderAdded.v1` and `OrderVoided.v1`. Migration `0011_orders.sql` gave every **Session** started before it a **Bill**, opened when the **Session** started. Any **Member** who may see the **Board** reads a **Session**'s **Orders**. Add Order needs `add-orders` and Void Order needs `void-orders`: the Worker checks `can()` against the D1 copy, and the `VenueObject` checks it again with whether the **Bill** is paid, so both are refused with `bill-paid` once it is.

- **Add Order** takes a **Session** of any status, Playing, Time's up or awaiting payment, until its **Bill** is paid, and one active **Menu item** with a quantity from 1 to 99 and an optional note of up to 100 characters, trimmed. An archived or unknown **Menu item** is refused with `MenuItemNotFound` (404) and a sold-out one with `MenuItemSoldOut` (409). It writes the `orders` row with the **Menu item**'s name and price copied, and `OrderAdded.v1` with `orderId`, `billId`, `sessionId`, `menuItemId`, `name`, `unitPrice`, `quantity` and `note`.
- **Void Order** takes an **Order** and a reason of up to 200 characters, trimmed. It sets `voided_at`, `voided_by` and `void_reason`, and writes `OrderVoided.v1` with the **Order**'s ids, name, price and quantity, so a **Handler** needs no other row. An unknown **Order** is refused with `OrderNotFound` (404) and a voided one with `OrderAlreadyVoided` (409). The row stays: the **Order** shows struck through, and pricing skips it.
- **Read** `GET /api/venues/:venueId/sessions/:sessionId/orders` returns the **Bill**'s id, every **Order** in the order they were added, voided ones too, and the total of the ones that aren't voided. Add and void return the same shape.
- **Live.** The **Board** carries `ordersTotal` for each running **Session** and each **Session** awaiting payment, one grouped sum over `orders`. Both **Events** change the **Board**, so every tablet gets the new total within a second. The list of **Orders** stays off the push, to keep it small: the tablet that opens it reads it.
- **Price in force.** An **Order**'s price each and quantity are the ones of its newest **Override**, or the copied ones: see [Overrides of Lines and Orders](#overrides-of-lines-and-orders). The read, `ordersTotal`, the **Board** and `OrderVoided.v1` all use the price in force, and each **Order** carries `recorded`, the copied price, when an **Override** changed it.
- **Pricing.** `pricedOrder` turns an **Order** into the `Order` that `computeBill` takes, and `ordersTotal` sums the ones that aren't voided as `computeBill` does. Neither **Event** has D1 rows. The `reports` **Handler** reads the billed **Orders** from `BillPaid` instead, so it doesn't want them.

### Counter sales

A **Counter sale** is a **Bill** with **Orders** and no **Table** or **Session**: a `bills` row whose `session_id` is null ([ADR 0010](./adr/0010-counter-sale-is-a-bill-without-a-session.md)). Migration `0012_counter_sales.sql` adds its `label`, `cancelled_at` and `cancelled_by`. Start and Cancel need `add-orders`: the Worker checks `can()` against the D1 copy, and the `VenueObject` checks it again, with whether the **Bill** is paid for a cancel. Neither **Event** has D1 rows.

- **Start Counter Sale** takes an optional label of up to 40 characters, trimmed. A blank label is a 400: the web app sends none instead. It writes the `bills` row and `CounterSaleStarted.v1` with `billId` and `label`.
- **Orders.** `GET` and `POST /api/venues/:venueId/counter-sales/:billId/orders` read and add **Orders** as for a **Session**, with the same checks, and `OrderAdded.v1` carries a null `sessionId`. Void Order takes any **Order**, whichever **Bill** it is on. An unknown, cancelled or **Session**'s **Bill** is refused with `CounterSaleNotFound` (404).
- **Cancel Counter Sale** takes an open **Counter sale**. One with an **Order** that isn't voided is refused with `CounterSaleHasOrders` (409), and a paid one with `bill-paid` (403). It sets `cancelled_at` and `cancelled_by` and writes `CounterSaleCancelled.v1` with `billId` and `label`. The row and its **Orders** stay. A cancelled **Counter sale** is gone: reading, adding to or cancelling it again is a 404.
- **Live.** Both **Events** change the **Board**. It lists the 10 newest open **Counter sales**, newest first, each with its label, when it opened, `billedOrders`, the count of **Orders** that aren't voided, and `ordersTotal`. One read over a partial index of the open **Counter sales** gives them, grouped with their **Orders**, so it touches about one row per open **Counter sale** and **Order**. The tablet shows them in "Awaiting payment" before the stopped **Sessions**, and offers "Cancel sale" only when `billedOrders` is 0.
- **Pricing.** `computeBill` takes `{ kind: "counter-sale" }` as the **Bill**'s terms and skips table time, the **Package** and the **Minimum charge**: a **Counter sale**'s **Bill** is its **Orders**, then discount, service charge, tax and total rounding.

### Showing a Bill

An unpaid **Bill** is never stored: Qulo prices it each time it is shown, with `showBill` from `packages/domain`, which calls `computeBill`. Reading it is a read, not a **Command**, so it writes no row and no **Event**. Any **Member** who may see the **Board** reads it: the Worker checks `can()` with `viewBoard` against the D1 copy, and the `VenueObject` checks it again.

- **Read** `GET /api/venues/:venueId/sessions/:sessionId/bill` and `GET /api/venues/:venueId/counter-sales/:billId/bill` return a `BillView`: the **Bill**'s id, its **Session**'s id or null, `estimate`, `pricedAt` (the server's `now`), the discount as given with its reason, or null, the **Lines**, the table time, **Orders** and total, and `overrides`, every **Override** of its **Lines** and **Orders**, oldest first. An unknown **Session** is `SessionNotFound` (404), and an unknown or cancelled **Counter sale** is `CounterSaleNotFound` (404).
- **Table time.** A stopped **Session**'s table time, **Package** and **Minimum charge** are priced with the pricing settings stored on its `sessions` row at the stop, or at an **Override** of its times, and each **Segment**'s own **Rate rules** version. `computeBill` takes them as `tableTimeSettings`, so a later change of settings never reprices them. The `VenueObject` logs a warning if the result differs from the stored `table_time`, which would mean the pricing engine changed since the stop, unless a **Line** **Override** is in force. A running **Session**'s table time is an estimate up to `now` with the settings in force, as the **Board**'s estimate is, and `estimate` is true.
- **The rest.** The **Orders** that aren't voided, the discount stored on the `bills` row, service charge, tax and total rounding use the **Venue**'s pricing settings in force when the **Bill** is shown, until it is paid. A paid **Bill** is read from its `bill_lines`: see [Paying a Bill](#paying-a-bill). A **Counter sale** has no table time and no **Minimum charge**.
- **Lines.** `billLineViews` turns the **Lines** into JSON: each table time **Line** with its **Table**'s name, its **Segment**'s id and its pieces, the **Package**, the **Minimum charge**, each **Order** with its quantity and price, then discount, service charge, tax (marked when included) and total rounding, as P8 to P11 and P13 say.
- **The tablet.** The **Bill** panel reads it with `GetSessionBill` or `GetCounterSaleBill`, and reads an estimate again every minute while it is open. Adding or voiding an **Order**, a discount, a stop and every **Override** refresh it. The Playing card's "Bill so far" doesn't call the server: `billEstimateAt` in `packages/api` prices it on the tablet from the **Board**, with the **Orders** as one **Line** of their total and the discount each running **Session** carries on the **Board**, which gives the same total.
- **Cost.** A read loads the **Session**, its **Segments** and their **Rate rules** versions, the **Orders**, the discount and the settings: a few dozen rows, and one pricing run.

### Discounts

A **Member** with `apply-discounts` gives a discount on an unpaid **Bill**, a **Session**'s or a **Counter sale**, with a reason, and changes it or takes it off until the **Bill** is paid (#82). The Worker checks the **Permission** with `can()` against the D1 copy. The `VenueObject` checks it again with whether the **Bill** is paid, so a paid **Bill** is refused with `bill-paid`. Migration `0013_discounts.sql` adds the discount to the `bills` row. Neither **Event** has D1 rows.

- **Apply Discount** `POST /api/venues/:venueId/bills/:billId/discount` takes `discount`, `{ percent }` in whole basis points from 0 to 10,000 (0% to 100% with up to two decimals) or `{ amount }` in whole rupiah, or null to take it off, and a `reason`, trimmed, from 1 to 200 characters. Anything else is a 400. An unknown **Bill** or a cancelled **Counter sale** is `BillNotFound` (404). The discount the **Bill** already has, or taking off none, is `DiscountUnchanged` (409) and writes nothing.
- **One transaction.** It stores the discount as given, with the reason, the server's `now` and the actor, or clears all five columns, and writes `DiscountApplied.v1` with `billId`, `sessionId` (null for a **Counter sale**), `discount`, `previous` (null when there was none) and `reason`, or `DiscountRemoved.v1` with `billId`, `sessionId`, `previous` and `reason`. The envelope holds who and when. It answers the `BillView` priced with the new discount.
- **Pricing.** The row keeps the discount as given, never what it took off: `computeBill` applies it each time the **Bill** is shown, so an amount stops at the subtotal then (P9), and the service charge and tax follow what is left (P11). An amount more than the subtotal is accepted, because a running **Session**'s subtotal still grows, and the **Bill** says it stops at the subtotal.
- **Live.** Both **Events** change the **Board**: each running **Session** carries its **Bill**'s discount, read in one query over the running **Sessions**' `bills` rows, so every tablet's "Bill so far" takes it off within a second.

### Overrides of a Session's times

A **Member** with `override-session-times` fixes a running **Session**'s start, a move, or a stopped, unpaid **Session**'s stop, with a reason ([ADR 0009](./adr/0009-overrides-and-corrections.md)). The Worker checks the **Permission** with `can()`. The `VenueObject` checks it again with the **Session**'s **Bill**: `billPaidOf` reads `bills.paid_at`, which [paying the Bill](#paying-a-bill) sets, and `can()` refuses an **Override** of a paid **Bill**.

- **The model.** A **Session**'s times are its first **Segment**'s start, each move, and its last **Segment**'s end once it stops. A move is one instant: the end of one **Segment** and the start of the next. An **Override** names each time by a **Segment** and an edge, and a move is stored as the start of the **Segment** after it, so overriding it moves both sides. The end of a **Segment** before the last is accepted and stored as the next one's start.
- **Never in place.** The recorded times in `sessions` and `segments` stay. Each changed time is a row in `session_time_overrides`, and `effectiveTimes` in `packages/domain` gives each **Segment**'s effective times: the newest **Override** of each time, or the recorded one. `loadSegmentsOf` and `loadRunningSegments` apply it, so pricing, the **Board** estimate, the **Package** clock and Time's up all use the effective times.
- **Checks.** `overrideTimes` in `packages/domain` refuses, with `SessionTimesRefused` (422) and a plain message: a start at or after its stop, a move outside the start before it and the stop after it, a time in the future by the server clock, a stop of a running **Session**, a **Segment** shorter than one whole minute (P1), and a time more than 24 hours from the one recorded (the cap keeps a typo from making a **Session** a year long, which pricing can't split in 10 ms of CPU). It checks only the **Segments** the change touches. A change to a time already in force is dropped, and an **Override** that changes nothing is refused.
- **Reason.** Required, trimmed, at most 200 characters. A missing or blank reason is a 400.
- **Repricing.** A stopped **Session** is priced again in the same transaction: each **Segment** by the **Rate rules** version in force when it first started, with the **Venue**'s pricing settings as they are at the **Override**. The new settings, minutes and table time replace the priced ones on the `sessions` row. The recorded stop stays.
- **History.** `GET /api/venues/:venueId/sessions/:sessionId/times` returns each **Segment**'s recorded and effective times and every **Override**: when, who and why. Any **Member** who may see the **Board** may read it. The Worker adds each actor's name from D1.
- **Live.** `SessionTimesOverridden.v1` changes the **Board**, so every tablet gets the effective times within a second.

### Overrides of Lines and Orders

A **Member** changes an **Order**'s price each and quantity, or the amount of a stopped **Session**'s table time, **Package** or **Minimum charge** **Line**, with a reason, until the **Bill** is paid (#83, [ADR 0009](./adr/0009-overrides-and-corrections.md)). An **Order** needs `override-orders` and a **Line** needs `override-lines`. The Worker checks the **Permission** with `can()` against the D1 copy, and the `VenueObject` checks it again with whether the **Bill** is paid, so a paid **Bill** is refused with `bill-paid`: a fix after payment is a **Correction**. Migration `0014_line_overrides.sql` adds `order_overrides` and `line_overrides`. Neither **Event** has D1 rows.

- **Override Order** `POST /api/venues/:venueId/orders/:orderId/override` takes `unitPrice` (Rp0 to Rp100,000,000), `quantity` (1 to 99) and a `reason`, trimmed, from 1 to 200 characters. It works on a running **Session**, a stopped one and a **Counter sale**. An unknown **Order**, or one on a cancelled **Counter sale**, is `OrderNotFound` (404), a voided one `OrderAlreadyVoided` (409), and the price already in force `OverrideUnchanged` (409). It writes an `order_overrides` row and `OrderOverridden.v1` with the **Order**'s ids, name, `recorded` (the copied price), `previous`, the new `unitPrice` and `quantity`, and `reason`, and answers the **Bill**. `OrderOverridden.v1` changes the **Board**, which carries `ordersTotal`.
- **Override Line** `POST /api/venues/:venueId/bills/:billId/lines` takes `line`, `{ kind: "table-time", segmentId }`, `{ kind: "package" }` or `{ kind: "minimum-charge" }`, an `amount` from Rp0 to Rp100,000,000, and a `reason`. Skipping the **Minimum charge** is an amount of 0. An unknown or cancelled **Bill** is `BillNotFound` (404). A running **Session**'s table time isn't priced, so it is `LineNotPriced` (409). A **Line** that isn't on the **Bill**, or any **Line** of a **Counter sale**, is `LineNotFound` (404), and the amount in force is `OverrideUnchanged` (409). It writes a `line_overrides` row and `LineOverridden.v1` with `billId`, `sessionId`, `line`, `recorded` (what Qulo worked out), `previous`, `amount` and `reason`, and answers the **Bill**. It doesn't change the **Board**: the "Awaiting payment" row shows table time as priced.
- **Never in place.** `orders` and the priced `sessions` row stay as recorded. `newestOverride` joins each **Order** to its newest `order_overrides` row by **Event** id. `lineAmountsOf` in `packages/domain` takes each **Line**'s newest **Override** that isn't dropped, and `computeBill` takes them as `lineAmounts`: each table time **Line** and the **Package** get their amount in force, the **Minimum charge** tops up the table time in force, then its own **Override** applies. Discount, service charge, tax and total rounding follow. Each changed **Line** carries `recordedAmount`, what Qulo worked out.
- **Dropped by a time fix.** An **Override** of a **Session**'s times prices its table time again, so it drops every **Line** **Override** of that **Session** made before it. Nothing is written for the drop: a `line_overrides` row is dropped when a `session_time_overrides` row of the same **Session** has a later **Event** id, and `droppedAt` is the time of the first one. Event ids are UUIDv7 from one clock, so they sort in the order the **Commands** ran. The **Bill** names each dropped **Override**, and the **Member** can make it again.
- **History.** The `BillView` carries every **Override** of the **Bill**: the **Line** or **Order**, what Qulo worked out or copied, the value before and the new one, who, when and why, and `droppedAt` for a dropped **Line** **Override**. The Worker adds each actor's name from D1.

### Paying a Bill

A **Member** with `record-payments` closes a stopped **Session**'s **Bill** or a **Counter sale** with its **Payments** (#84, [ADR 0009](./adr/0009-overrides-and-corrections.md)). The Worker checks the **Permission** with `can()` against the D1 copy. The `VenueObject` checks it again, and checks `record-balances-owed` or `record-write-offs` when the **Payments** come short. Migration `0015_payments.sql` adds `bill_lines`, `payments`, `balances_owed` and `write_offs`, and the closing columns on `bills`. `BillPaid.v2` has no D1 rows: the `reports` **Handler** (#102) and the `receipts` **Handler** (#103) read it from the queue.

- **Pay Bill** `POST /api/venues/:venueId/bills/:billId/pay` takes `total`, the total the tablet showed, up to 10 `payments`, each a `method` and an `amount` from Rp1 to Rp100,000,000, a `tip` in whole rupiah, and `shortfall`: null, `{ kind: "balance-owed", customerName, note }` with a name of 1 to 80 characters and an optional note of up to 200, or `{ kind: "write-off", reason }` with a reason of 1 to 200. Text is trimmed. Anything else is a 400.
- **Checks, in order.** An unknown or cancelled **Bill** is `BillNotFound` (404). A paid one is `BillAlreadyPaid` (409), before the **Permission**, so the second of two tablets learns it is paid. A running **Session** is `SessionStillPlaying` (409). The `VenueObject` prices the **Bill** as [Showing a Bill](#showing-a-bill) does, and a total that differs from `total` is `BillTotalChanged` (409), so a **Member** never pays a **Bill** they didn't see. Then `settle` in `packages/domain` refuses with `PaymentRefused` (422) and a plain message: a method the **Venue** doesn't accept, **Payments** short without a `shortfall`, a `shortfall` when nothing is short, or a `tip` more than the extra.
- **Methods.** A method matches the **Venue**'s `paymentMethods` setting without regard to case, and the **Payment** copies the **Venue**'s spelling, so renaming or removing it later never changes the **Payment**. The `BillView` carries `paymentMethods`, because a Cashier can't read the settings. Every method can give change.
- **The difference.** The **Payments** less the total is the extra: `tip` of it stays as a **Tip**, and the rest is change. When they come short, the rest is the **Balance owed** or the **Write-off**. A **Bill** with no **Payments** and a **Balance owed** is accepted. Either way the **Bill** is closed.
- **One transaction.** It writes the `bill_lines` from `billLineViews`, a `payments` row per **Payment** with a UUIDv7 id, any `balances_owed` or `write_offs` row, and sets `paid_at`, `paid_by`, `business_day`, `change_given`, `tip` and a new `receipt_token` on `bills`, then writes `BillPaid.v2`. The **Business day** comes from `businessDayOf` with the **Venue**'s time zone and cutoff at the close. The **Event** carries `billMoneyOf`: the sales split into table time (with the **Package** and **Minimum charge**) and food and drinks after the discount, the discount, service charge, tax, whether it was included, rounding and total, with the billed **Orders**, so a report **Handler** reads no other row. It also carries the **Receipt**: see [Receipts](#receipts). Every earlier **Command** on the **Bill** refuses once `paid_at` is set, and the `VenueObject` runs one **Command** at a time, so two tablets can't pay one **Bill** twice.
- **A paid Bill.** Reading it returns the stored **Lines**, with the totals worked out from them by `billMoneyOf`, and `paid`: when and by whom it closed, its **Business day**, each **Payment**, the change, the **Tip**, and any **Balance owed** or **Write-off**, and the **Receipt** token. A later change of **Venue settings**, **Rate rules** or pricing never reprices it, and only a **Correction** adds to it: see [Correcting a paid Bill](#correcting-a-paid-bill). Collecting its **Balance owed** adds to its history, not to its **Lines**: see [Collecting a Balance owed](#collecting-a-balance-owed). `pricedAt` is when it closed.
- **Live.** `BillPaid.v2` changes the **Board**: the **Session** or **Counter sale** leaves "Awaiting payment" on every tablet. The tablet that closed it keeps the paid **Bill** open, with its change.
- **Cost.** One pricing run, as a read, then about 15 to 40 row writes: one per **Line** and **Payment**, plus the `bills` row and the **Event**.

### Collecting a Balance owed

A **Bill** with a **Balance owed** is closed, and its **Lines** and **Payments** never change. A **Member** collects the **Balance owed** later, in full or in part, or writes off what is left (#85, [ADR 0009](./adr/0009-overrides-and-corrections.md)). Each one adds to the **Bill**'s history and counts on the **Business day** it happens: the owner decided on 12 December 2026 that reports show it as collected that day, not as new sales. Migration `0016_balance_owed_collections.sql` adds `balance_owed_collections`, `settled_at` on `balances_owed` with a partial index of the open ones, and `balance_owed_id` and `business_day` on `write_offs`. Neither **Event** has D1 rows: the `reports` **Handler** (#102) and the `receipts` **Handler** (#103) read them from the queue.

- **List** `GET /api/venues/:venueId/balances-owed` returns the open **Balances owed**, newest first, at most 100, with `more` when there are others, the **Venue**'s time zone and its **Payment methods**. Each carries the customer's name, note, `amount` when the **Bill** closed, `left`, each collection so far, what the **Bill** was for (a **Session**, by its last **Table**, or a **Counter sale**, by its label), the **Business day** it closed on, and who closed it when. Any **Member** who may see the **Board** reads it, through `ViewBoard`, as they read a paid **Bill**. It starts from the partial index of open ones, so it never walks the settled ones.
- **Collect Balance Owed** `POST /api/venues/:venueId/balances-owed/:balanceOwedId/collect` takes `left`, what the tablet showed as still owed, a `method` and an `amount` from Rp1 to Rp100,000,000. It needs `collect-balances-owed`. An unknown **Balance owed** is `BalanceOwedNotFound` (404), a settled one `BalanceOwedSettled` (409), and a `left` that isn't what is left now `BalanceOwedChanged` (409), so two tablets never collect the same money twice. Then `collect` in `packages/domain` refuses with `CollectionRefused` (422) a method the **Venue** doesn't accept and an amount more than is left: the **Member** gives back change and records what goes toward the **Balance owed**.
- **Write Off Balance Owed** `POST /api/venues/:venueId/balances-owed/:balanceOwedId/write-off` takes `left` and a `reason` of 1 to 200 characters, trimmed. It needs `record-write-offs`, through the `WriteOffBalanceOwed` action of `can()`, since `RecordWriteOff` refuses a paid **Bill**. It refuses as Collect does, and gives up all that is left.
- **One transaction.** A collection writes a `balance_owed_collections` row with a UUIDv7 **Payment** id, the method's name as the **Venue** spells it and the **Business day** from `businessDayOf` now, sets `settled_at` when nothing is left, and writes `BalanceOwedCollected.v1` with `balanceOwedId`, `billId`, `sessionId` (null for a **Counter sale**), `businessDay`, `paymentId`, `method`, `amount` and `left`. A **Write-off** writes a `write_offs` row with the **Balance owed** and its **Business day**, sets `settled_at`, and writes `BalanceOwedWrittenOff.v1` with `balanceOwedId`, `billId`, `sessionId`, `businessDay`, `amount` and `reason`. Each answers the **Balance owed** with its history. What is left is never stored: `leftOf` works it out from the amount, the collections and the **Write-off**.
- **The Bill's history.** A paid **Bill**'s `paid.balanceOwed` carries each collection, oldest first, with who and when, any **Write-off** of the rest, `left` and `settledAt`. `paid.writeOff` stays the **Write-off** made when the **Bill** closed. The Worker adds each actor's name from D1.
- **Live.** Neither **Event** changes the **Board**: a paid **Bill** isn't on it. The tablet reloads the list and any open **Bill** after a collection or a **Write-off**.
- **Cost.** A collection or a **Write-off** reads the **Balance owed**, its **Bill** and its history, and writes two or three rows and the **Event**. The list reads at most 101 rows and their collections.

### Correcting a paid Bill

A paid **Bill** is never edited. A **Member** with `correct-bills` adds a **Correction** to it, with a reason (#86, [ADR 0009](./adr/0009-overrides-and-corrections.md)). The Worker checks the **Permission** with `can()` against the D1 copy, and the `VenueObject` checks it again with whether the **Bill** is paid, so an unpaid one is refused with `bill-not-paid`. Migration `0017_corrections.sql` adds `corrections`, and a partial index of paid **Bills** by **Business day** and `paid_at` for the Paid Bills page. `BillCorrected.v1` has no D1 rows and doesn't change the **Board**: the `reports` **Handler** (#102) and the `receipts` **Handler** (#103) read it from the queue.

- **Paid Bills** `GET /api/venues/:venueId/paid-bills?businessDay=2026-12-12` returns the **Bills** paid on that **Business day**, or today's without one, newest first, at most 200, with `more` when there are others, the **Venue**'s time zone, the day and today. Each carries what it was for (a **Session**, by its last **Table**, or a **Counter sale**, by its label), when and by whom it closed, its total, its corrected total, and how many **Corrections** it has. Any **Member** who may see the **Board** reads it, through `ViewBoard`. The totals come from the stored `bill_lines` and the price fixes in SQL, so the list never prices a **Bill**.
- **Correct Bill** `POST /api/venues/:venueId/bills/:billId/corrections` takes `corrections`, how many the tablet showed, a `reason` of 1 to 200 characters, trimmed, and one `correction`: `{ kind: "refund", method, amount }`, `{ kind: "extra-payment", method, amount }` with an amount from Rp1 to Rp100,000,000, `{ kind: "payment-method", paymentId, method }`, or `{ kind: "price-fix", amount }` with a signed amount, not 0, up to Rp100,000,000 either way. Anything else is a 400.
- **Checks, in order.** An unknown or cancelled **Bill** is `BillNotFound` (404). Then `can()` refuses a **Member** without `correct-bills` and an unpaid **Bill** with `NotAllowed` (403). A `corrections` that isn't how many the **Bill** has now is `BillCorrectionsChanged` (409), so a **Member** never corrects a **Bill** they didn't see. Then `correct` in `packages/domain` refuses with `CorrectionRefused` (422) and a plain message: a method the **Venue** doesn't accept, a refund more than the **Bill** took in, a **Payment** the **Bill** doesn't have, a change to the method a **Payment** has already, or a price fix that takes the total below Rp0.
- **Taken in.** `correctedMoneyOf` works out what the **Bill** took in: its **Payments** less the change, which keeps the **Tip**, each collection of its **Balance owed**, and each extra **Payment**, less each refund. A refund can't take it below Rp0. A change of **Payment method** moves one whole **Payment** and changes no amount. A price fix changes the corrected total only.
- **Business day.** `correctionBusinessDay` reads the `correctionsCountToward` **Venue setting**: `correction-day` gives the **Business day** now, by the **Venue**'s time zone and cutoff, and `bill-day` gives the one the **Bill** closed on, stored in `bills.business_day`. The **Bill** stays on the Paid Bills page of the day it closed.
- **One transaction.** It writes a `corrections` row with a UUIDv7 id, the method's name as the **Venue** spells it, and `BillCorrected.v1` with `correctionId`, `billId`, `sessionId` (null for a **Counter sale**), `businessDay`, `billBusinessDay`, the `correction` with its amounts and method names, `reason` and the corrected `total`. An extra **Payment** gets its own UUIDv7 **Payment** id, so a later change of **Payment method** can name it. It answers the paid **Bill**.
- **The Bill.** A paid **Bill**'s `paid` carries `corrections`, oldest first, each with its **Business day**, who, when and why, `correctedTotal`, `takenIn` and `paymentsInForce`: each **Payment** with the method in force after every change. The **Lines**, `paid.payments` and the **Balance owed** stay as they were. The Worker adds each actor's name from D1.
- **Cost.** A **Correction** reads the **Bill**, its **Lines**, **Payments**, collections and **Corrections**, and writes one row and the **Event**. The list reads at most 201 rows from the index, each with a sum of its **Lines**.

### The live Board

Every tablet on the **Board** shows the same **Board** within a second (#22). The `VenueObject` pushes it over WebSockets, with Cloudflare's hibernation API, so an idle socket costs no duration.

```text
tablet ── GET /api/venues/:venueId/board/live (WebSocket) ──▶ Worker
            Worker: auth session cookie, Origin, membership and can(ViewBoard) in D1
            forwards to VenueObject.fetch, naming the User in x-qulo-board-watcher
VenueObject.fetch
  actorOf(User) and can(ViewBoard) again, from its own tables
  accept a hibernatable WebSocket, attachment { userId }
  send the whole Board

any Command ─▶ appendEvents ─▶ noteEvents: what each Event does to the Board
            ─▶ (transaction commits) ─▶ flushBoard after the call:
                 board       build the Board once, send the same text to every socket
                 watchers    check every socket's Member again, close 4403 if they may not see it
                 venue-gone  close every socket 4404
```

- **Connect.** Only a signed-in **Member** of the **Venue** connects. The Worker checks the auth session cookie, that the `Origin` is the app's own, the membership in D1 and `can()`, as for any request. A refusal is a plain HTTP answer: 401 without a valid auth session, 404 for a **User** who isn't a **Member**, as for a **Venue** that doesn't exist. Then the `VenueObject` checks the membership again from its own tables, accepts the socket, keeps the **User**'s id in its attachment, and sends the whole **Board**. A tablet that reconnects gets the whole **Board** this way, so it never shows a stale one.
- **One hook.** `appendEvents` passes every **Event** a **Command** writes to `boardEffectOf` in `board-cache.ts`. It says whether the **Event** changes the **Board**, changes who may watch, deletes the **Venue**, or does none of these. The match is exhaustive, so a new **Event** doesn't compile until its author decides. A **Command** never calls the hook itself. The `VenueObject` pays what is owed in `flushBoard`, after the call, from committed state: every `VenueObject` method that runs a **Command** ends with `afterCall`, so a new method must too. A **Command** that rolls back costs one needless push of an unchanged **Board**, never a wrong one.
- **What is pushed.** The whole **Board**, as `BoardPush` JSON (simpler than changes, and the same message serves a reconnect). With 30 playing **Tables** it is about 15 KB. Outgoing messages are free.
- **Clock-driven state stays on the tablet.** The **Board** carries the server's `now`, and the tablet counts running time from it, corrected by the offset it measured. It prices each running **Session**'s estimate itself with `estimateAt`, the same pricing engine the server uses, from the settings, **Segments** and **Rate rules** versions the **Board** carries. It moves a **Package session** into the warning and Time's up with `packagePhaseAt` from `packages/domain`, at the instants the server sent, so every tablet changes at the same second. The `VenueObject` never pushes on a timer.
- **The cache.** The **Board**'s snapshot is in the `VenueObject`'s memory. It holds no `now`: when a **Package** runs out and warns doesn't move while its **Session** runs, so a read finds each phase and Time's up from the snapshot at that moment. A **Command** that changes the **Board** drops it, and the push after the **Command** builds it again, once, from SQLite. With no socket open, nothing is built until the next read. Pushes, reconnects and HTTP reads come from memory. Hibernation drops the memory, so the first read after waking builds it again. A snapshot read while a **Command** ran is used once and not kept. Building the **Board** with 30 playing **Tables** takes about 1.6 ms in Node, and reading it from memory about 0.7 ms (the 30 estimates and `can()`). Wall time is an upper bound on CPU time.
- **Removed Members and deleted Venues.** Removing a **Member**, changing a **Role** or handing over the **Owner** makes the `VenueObject` check every socket's **Member** again. A socket whose **User** may no longer see the **Board** closes with 4403 (close, not downgrade; today any **Member** may see the **Board**, so only a removed **Member**'s socket closes). Deleting the **Venue** closes every socket with 4404.
- **Liveness without chatter.** A tablet sends only `ping`, once a minute and when its window gets focus. Cloudflare answers `pong` through the hibernation API's auto-response, without waking the object or billing duration. A socket that doesn't answer within 10 seconds counts as dropped.
- **Reconnect.** When the socket drops, the tablet keeps the last **Board**, says it is reconnecting, and reconnects with backoff: 1 second, doubling to 30, with jitter. While disconnected it reads the **Board** over HTTP every 60 seconds. It reads at once when it has no **Board** yet, or when the socket closed with 4403 or 4404. That read fails with `VenueNotFound` or `NotAllowed` for a **User** who may no longer see the **Board**, and the tablet stops trying.
- **Not yet tested in workerd by CI.** The Node harness tests the hook, the cache, both auth checks and the pushes through stand-in sockets. The real `fetch` upgrade, the attachment across hibernation and the auto-response were checked by hand with `alchemy dev`. See [The integration harness](#the-integration-harness).

### Deleting a Venue

Only the **Owner** deletes a **Venue**, and only after typing its name. The `VenueObject` checks both again. Deleting must never leave a half-deleted **Venue**, so it runs in three steps, and each one is safe to repeat:

1. In one transaction, the `VenueObject` drops every row of `d1_behind`, writes `VenueDeleted.v1` and sets `deleted_at` on its `venue` row. From then on it refuses every **Command** and read as not found, and the Worker answers 404. Writing **Events** checks `deleted_at` inside each transaction, so a **Command** that started earlier writes nothing.
2. It marks the **Venue** deleted in D1, with `venues.deleted_at`. This is the D1 write of `VenueDeleted.v1`, so a failure is retried from the alarm like any other. From then on every D1 read of **Venues** skips it: the list of **Venues**, **Memberships**, the one-**Venue** rule and **Receipts**. An **Invite** link still finds it in `invites`, and its `VenueObject` answers 404. So the delete feels done at once.
3. Once nothing is behind and the queue has accepted every **Event**, `VenueDeleted.v1` too, it erases its storage with `deleteAll()`, the **Event** log too, and deletes its alarm. The alarm sends `VenueDeleted.v1` about 10 seconds after the delete, then erases. If the queue refuses, the storage waits for the retry.

The D1 rows go through the queue, in two parts (#104):

- **The `cleanup` Handler** gets `VenueDeleted.v1` a few seconds later. In one batch it deletes the **Venue**'s `venues`, `memberships`, `roles` and `invites` rows, and lists the **Venue** in `venue_cleanups`. Each statement is safe to repeat.
- **Cron's sweep** (`apps/api/src/cleanup/sweep.ts`) erases the rest: `receipts`, `receipt_history`, every `report_` table, `invite_emails`, `failed_messages` and `outboxes_behind`, and `invites`, `memberships` and `roles` again. Each run takes the 2 **Venues** swept longest ago and deletes at most 20 rows of each table for each, in one D1 batch: at most 680 rows a run. A **Venue** with a long history takes several runs, so one delete never uses a large part of the 100,000 rows D1 writes a day.
- **Late rows.** A message that failed before the delete can still arrive and write a **Receipt** or a **Read model**. So a **Venue** leaves `venue_cleanups` only once a sweep finds nothing left and it was deleted 24 hours ago, the time the queue keeps a message.
- **What stays.** `handled_events` rows hold no **Venue** id and no personal data, so they stay.

While D1 is down, D1 still lists the deleted **Venue** until the mark lands, the way it lags after any **Command** ([ADR 0007](./adr/0007-venue-object-writes-its-d1-rows.md)). Every page that asks the `VenueObject` gets 404. The former **Owner** can create a new **Venue** once the mark lands, because the one-**Venue** rule reads `venues.owner_id` and skips a deleted **Venue**.

### Deleting an account

A **User** deletes their account on the Account page, after typing their own email. It must never leave half an account, so it runs in four steps, and a retry finishes the job:

1. The Worker checks `can()` with `DeleteAccount`, from D1's `venues.owner_id`. An **Owner** is refused with `owns-a-venue`: they hand over the **Owner** **Role** or delete the **Venue** first, because every **Venue** keeps exactly one **Owner**.
2. The **User** leaves every **Venue** D1 lists for them, through each `VenueObject`'s Leave Venue **Command**, with the **User** as actor. Each writes `MemberRemoved.v1` and its D1 row, as leaving by hand does. A **Venue** they already left, or one that is deleted, counts as left. If the `VenueObject` says they are its **Owner**, the delete is refused as in step 1.
3. Only when every **Venue** is left, one D1 batch deletes their **auth sessions**, erases the email of their **Magic links** and marks them used, and clears the `users` row: the email becomes `deleted:<id>`, which is not an email, and the name and Google subject become null. If any **Venue** fails, nothing about the account is deleted, and the page asks the **User** to try again.
4. The Worker clears the auth session cookie. The web app shows the sign-in page with a notice.

The `users` row stays, with only its id, because removed `memberships` rows point at it, and they keep a late older **Event** from bringing the **Member** back ([ADR 0007](./adr/0007-venue-object-writes-its-d1-rows.md)). Deleting the row would cascade to them. The email can sign up again, by **Magic link** or Google, as a new **User** with a new id and no **Memberships**. Pending **Invites** to the email stay, so the new **User** can accept them, and **Invites** the **User** sent stay valid.

**Events** never change, so the **Event** logs of the **Venues** keep the old **User** id, such as the actor of each **Event**. Nothing links that id to a person any more, but `MemberInvited` holds the invited email, and so does D1's copy in `invites`.

One request leaves at most 20 **Venues**, 5 at a time. Each is one call to a `VenueObject`, and the Worker's own work is a few D1 queries, whatever the count, so a request stays far inside the Free plan's 50 D1 queries and 1,000 calls to Cloudflare services per request, and its 10 ms of CPU: the Worker only encodes each call and waits. A **User** in more than 20 **Venues** gets "try again", and each try leaves the next 20.

What it doesn't cover: a **Venue** D1 doesn't list yet, because the `VenueObject`'s D1 write is behind, isn't left. Its `VenueObject` keeps the old id as a **Member**. Nobody can sign in as that id, and the Members page doesn't show it.

## Sign-in and authorization

- **Google**: OpenID Connect with PKCE, a nonce, and a `state` kept in a signed cookie for 10 minutes. A Google account joins the User with the same verified email. After that, the account finds its User even if its email changes. A sign-in that fails comes back to `/sign-in?signInError=<code>`, and the page says why.
- **Magic link**: a random token, stored only as a hash, single use, and expired after 15 minutes. Sent through Resend. A `returnTo` path in the link, such as an **Invite** link, opens after sign-in. Only a path of the app is kept.
- **Invite**: a random token, stored as a hash, that works once and expires after 7 days. `MemberInvited.v2` also carries it sealed with `INVITE_TOKEN_KEY`, and the `email` **Handler** opens it to email the link (see [Invite emails](#invite-emails)). The inviter can always copy the link. Accepting needs an **Auth session** with the invited email.
- **Auth session**: a random token in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie, stored as a hash in D1.
- **Operator**: a platform right, not a **Venue** **Permission**, so it never goes through `can()`. The `RequireOperator` middleware lets a request through only with an auth session of a **User** whose id is in `OPERATOR_USER_IDS`, and answers 404 to everyone else, signed out included. See [ADR 0011](./adr/0011-operator-pages-are-a-platform-check.md).
- **Policy**: one pure function, `can(actor, action, resource)`, in `packages/domain`. The `VenueObject` finds the actor for a **Command** in its own `members` and `roles` tables, not in the D1 copy. Before that, the Worker checks the membership in D1, so a **User** who isn't a **Member** gets 404. A **Member** without the **Permission** gets 403 with the reason from `can()`. Each **Venue** makes its own **Roles** from a fixed list of **Permissions**. The built-in **Owner** holds every **Permission**. Rules on top: only the **Owner** deletes the **Venue** or hands over the **Owner** **Role**, nobody grants a **Permission** they don't hold, nobody edits the **Role** they hold or changes their own **Role**, the **Owner** can't be removed or given another **Role**, a new **Owner** can't own another **Venue**, any **Member** but the **Owner** may leave without a **Permission**, an **Owner** can't delete their account, a **Role** that **Members** or pending **Invites** hold can't be deleted, a paid **Bill** changes only through a **Correction**, and **Demo venues** can't send email or **Invites**. See [ADR 0006](./adr/0006-custom-roles-with-a-built-in-owner.md) and [ADR 0009](./adr/0009-overrides-and-corrections.md).

See [ADR 0004](./adr/0004-google-and-magic-link-sign-in.md) for why we write sign-in ourselves.

## Demo venues

"Try the demo" on the landing page (`apps/web/src/components/try-demo.ts`) calls `POST /api/demo`, which creates a **Demo venue** for the visitor with no sign-up, and then opens its **Board**. Turnstile runs as soon as the landing page opens, in `interaction-only` mode, so its token is usually ready by the press and the widget shows only when Cloudflare wants the visitor to act. A press before the token waits for it. Built in #114, in `apps/api/src/demo/` and `apps/api/src/venue/demo-commands.ts`. The seed and the history are plain data in `packages/domain/src/demo.ts`.

1. **The guard.** The abuse guard checks the per-address limit and Turnstile for `create-demo-venue`. Then a daily cap: at most 40 visitors not yet deleted (`demoVenuesPerDay`), so at most 40 **Demo venues** in 24 hours. Past it, the endpoint answers 503 `DemoUnavailable`, and the next one frees up when cron deletes the oldest.
2. **The visitor.** The Worker inserts a temporary **User** in D1: named "Demo visitor", with the email `demo-<id>@demo.invalid` (`.invalid` is reserved, so no mail reaches it and it can't clash with a real address), and an expiry 24 hours ahead.
3. **The Venue.** The new **Venue**'s `VenueObject` handles one **Command**, Create Demo Venue. It runs the same **Commands** a **Member** would, each under a clock set some minutes before now, oldest first: Create Venue with the seed **Venue settings** (the suggested answers, and a **Receipt** footer that says it's a demo), which also writes `DemoVenueCreated.v1` in the same transaction; day and night **Rate rules** for Regular and VIP; a **Package**; the Menu; then **Sessions** on four **Tables**, one a **Package session** near its end and one moved to VIP, **Orders**, one **Session** stopped and awaiting payment, and a Reserved **Table**. Each **Command** writes its state and **Events** in its own transaction, as always, all with the request's correlation id. The visitor is the **Owner**. The **Demo venue** skips setup.
4. **The history.** The Worker writes two weeks of past sales straight into the `reports` **Read models**, in one D1 batch of five statements: revenue, item sales, table usage, **Table** names and one **Correction** for each of the 14 **Business days** before today. `demoHistory` makes them from the seeded **Tables** and **Menu items**, the same for the same **Venue**, and each day adds up from its **Sessions** and its food and drinks. The **Paid Bills** page has no history: it reads the `VenueObject`. A failed write leaves the reports without history and the demo still opens.
5. **Sign-in.** The visitor gets an auth session that ends with the **Demo venue**. Using it never extends it, as it does for a real **User**. `GET /api/auth/me` answers its end as `demoEndsAt` (null for everyone else), and the web app shows a banner with it on every page, and "Demo visitor" in place of the email.
6. **Deleting.** Every 15 minutes, cron (`apps/api/src/demo/expiry.ts`) reads D1 for up to 5 **Demo venues** whose expiry passed, the longest expired first, and calls `expireDemoVenue` on each `VenueObject`. The `VenueObject` checks its own `venue` row: it deletes the **Venue** only if it is a demo and its expiry passed, and answers `kept` otherwise, so a real **Venue** never goes even if D1 is wrong. It deletes through the same path as Delete Venue, in the **Owner**'s name, so `VenueDeleted.v1`, the `cleanup` **Handler** and the sweep erase the D1 rows. Then cron deletes every expired visitor who is no longer in a **Venue** still standing. That ends their auth sessions and their memberships, which cascade. A visitor whose **Venue** wasn't deleted yet waits for the next run. A second run finds nothing more to do, and a **Venue** already deleted answers `gone`.

A **Demo venue** can't send email or **Invites** (`can()`). Its **Events** go to the queue as any **Venue**'s do, so a paid **Bill** reaches the reports and the **Receipt** a few seconds later.

What one costs:

- **Durable Objects.** One RPC. In Node, Create Demo Venue takes about 13 ms, five times Create Venue with 30 **Tables** (2.6 ms), because it runs 32 **Commands**. Production's Create Venue cost 73 ms of CPU, so this is over the 10 ms limit too: see [CPU time](#cpu-time).
- **SQLite.** 48 **Events**, about 11 KB, and a few hundred rows.
- **Queues.** The 48 **Events** fit one message: 3 operations.
- **D1 writes.** About 275 rows of history, the visitor and their auth session, the **Venue**'s rows, and the **Handlers**' rows for 48 **Events**: about 450 rows. The cleanup sweep later deletes about as many. At the daily cap of 40, that is about 36,000 rows a day, about a third of the 100,000. The cap is there for this.
- **Cron.** Deleting takes one RPC per **Demo venue**, at most 5 a run, so 96 runs a day can delete 480, far above the cap of 40. A run with no expired **Demo venue** costs one D1 read and one D1 delete that finds nothing.
- **The sweep.** A deleted **Demo venue**'s table usage takes the sweep about 7 runs of 20 rows, and a run sweeps 2 **Venues**, so it keeps up with about 27 **Demo venues** a day. More than that waits for quieter days.

## Abuse protection

A public request that costs us something goes through one guard (`apps/api/src/abuse/guard.ts`). "Send magic link" and "Try the demo" use it. The guard checks two things, in this order:

1. **Per address:** at most 5 requests a minute from one IP address for each action. The Workers Rate Limiting binding counts them. It counts per Cloudflare location, so the limit is soft.
2. **Turnstile:** the server sends the widget's token to Cloudflare's `siteverify` before it does anything else. With no Turnstile keys set, the check is off and the other limits still apply.

"Send magic link" adds two limits, counted from the `magic_links` table in D1:

- **Per email:** at most 3 links an hour.
- **Per day:** at most 80 links a UTC day. Resend Free sends 100 emails a day, and the rest are kept for **Invites**. Past the cap, email sign-in says it is unavailable and offers Google.

Every answer is the same whether or not the email has an account.

"Try the demo" adds a daily cap on **Demo venues**: see [Demo venues](#demo-venues).

Invite emails are capped at 20 a UTC day for all **Venues**, counted from the `email` **Handler**'s claims in `invite_emails`. Past the cap the **Invite** is still saved, and the inviter copies the link. With the magic link cap of 80, that keeps Qulo inside Resend's 100 emails a day.

The Rate Limiting binding works on the Free plan. Cloudflare's docs didn't say. On 11 December 2026 the production deploy created the binding on the Free account, and the 7th request from one browser in a minute got a 429. It let 6 through, not 5, because Cloudflare counts per location and the count is eventually consistent. That is fine for a per-address limit. If the binding fails at runtime, the guard lets the request through and logs a warning.

## Observability

Each unit of work writes one structured log line, a "wide event", to Workers Logs. Code on the way adds fields to the line, and `src/wide-event.ts` writes it once, when the work ends. Workers Logs indexes each field, so a query can filter on any of them.

| Unit of work | `kind` | Fields besides `duration_ms`, `outcome` and what the work added |
| --- | --- | --- |
| HTTP request | `http` | `method`, `route`, `status`, `user_id` when signed in, `venue_id` when the route names one, `correlation_id` for a **Command** |
| `VenueObject` call | `command` | `command` (such as `StartSession` or `ReadBoard`), `venue_id`, `actor_id`, `correlation_id`, and on success `event_ids` and `event_types` |
| Opening a **Board** socket, in the `VenueObject` | `command` | `command: WatchBoard`, `venue_id`, `actor_id` |
| `VenueObject` alarm | `alarm` | `venue_id`, and the `events`, queue `messages` and `bytes` it sent |
| Queue message | `queue` | `queue`, `attempts`, `venue_id`, what the **Handlers** did |
| Cron run | `cron` | what each job did |

- **One correlation ID** follows a **Command** from the request to its **Events** and every **Handler** that ran. The Worker's line and the `VenueObject`'s line for the same **Command** carry the same `correlation_id`.
- **Outcome.** `ok`, `refused` (a 4xx answer, or a **Command** that `can()` or a rule refused, with its tag in `refusal`) or `error`. A refused or failed **Command** rolled back, so its line has no `event_ids`.
- **Logs inside the work** don't write lines of their own. `Effect.logInfo` and friends add their message to `logs`, an error's cause to `errors`, and their annotations to the line. A warning or an error raises the line's level, so Workers Logs shows it as one. Use `WideEvent.annotate` instead of `Effect.annotateLogsScoped` to add a field.
- **The route** is the template, such as `/api/venues/:venueId/board`, never the path. No path parameter, such as a **Receipt**'s token, reaches the logs. The query string never does either.
- **Never logged:** an email address, a token or a cookie. The Worker logs no request header and no body, and takes only the ids above from a **Command**. As a backstop, every line masks anything shaped like an email address, such as one inside an error message from Resend. `tests/wide-event.test.ts` checks a sign-in, an **Invite** and a **Receipt** for each.
- **Duration** is the Workers clock, which advances only while the code waits for I/O. It shows waiting, not CPU time. Workers Logs records each invocation's CPU time on its own, because `invocationLogs` is on.
- **Cost.** One line costs about 0.1 to 0.2 ms of CPU in `alchemy dev`, almost all of it the `console.log` call. Matching the route costs about 0.01 ms. See [CPU time](#cpu-time).

## Testing

| Layer | What | Tool | In the required `Ready` check |
| --- | --- | --- | --- |
| Domain | Pricing, rounding, time window splits, packages, moves, policy, business day | `@effect/vitest`, tables of cases | Yes |
| Integration | `VenueObject` **Commands**, the outbox, the consumer, handlers, the HTTP API | Vitest in Node, over in-memory SQLite stand-ins for D1 and the `VenueObject`'s storage | Yes |
| End to end | Demo, start a table, add an order, check out, open the receipt | A real browser | No, a separate job until the UI settles |

### The integration harness

Integration tests run in Node with `vp test`, not inside workerd. Chosen in M1 with Create Venue, the first `VenueObject` **Command**.

- **`VenueObject` Commands** run as Effect programs, the same code the real object runs, over `tests/support/sqlite-do.ts`. It is a `node:sqlite` database behind the part of the Durable Object storage API that `@effect/sql-sqlite-do` calls: `sql.exec` and `transaction`. It applies every file in `venue-migrations` from empty.
- **D1** is `tests/support/sqlite-d1.ts`, a `node:sqlite` database behind the part of the D1 binding that `@effect/sql-d1` calls. It can make every batch fail, to test a D1 outage.
- **The HTTP API** runs through `tests/support/app.ts`: the Worker's HTTP app with a stand-in `VenueObject` binding that gives each **Venue** id its own stand-in object over the same D1.
- **The outbox** is checked by `tests/outbox.test.ts`. It runs every `VenueObject` method, taken from the class's type, so a new **Command** fails type checking until it has a case. For each one it compares every table of the object's SQLite before and after. A write that changes a state table must add an `events` row with `sent_at` null, and one that changes none must add no row. It runs each write a second time to check the same rule. A write that adds **Events** must set the alarm to send them within 10 seconds. A read must change nothing at all, not even `d1_behind`. Every row it writes must decode as a member of `VenueEvent`, and a sample of every member must decode from its stored row.
- **Event schemas** are checked by `tests/event-schemas.test.ts`. It compares the JSON Schema of every member of `VenueEvent` with its snapshot in `event-schemas/`, and fails when a snapshot has no member left. See [Releases](./engineering/releases.md#add-an-event-version).
- **The consumer** is checked by `tests/consumer.test.ts`, with test **Handlers** that count their writes in a scratch table, so a repeat shows as a second row. It checks that each **Handler** gets only what it wants, that a repeated or repacked message changes nothing, a delivery that loses a race, a **Handler** that fails, dies or answers a write D1 refuses, a message that doesn't decode, and the dead-letter consumer.
- **The reports Handler** is checked by `tests/reports.test.ts`. A night of **Sessions**, a move, **Overrides** of times, voided **Orders**, a discount, a **Counter sale**, a **Tip**, a **Balance owed** collected and written off the next day, and **Corrections** under both answers of "Corrections count toward" runs through the HTTP API with the alarm held back, so every **Event** waits in the log. Then the consumer gets the whole log, and the report must match the paid **Bills**. It feeds every **Event** alone, twice and out of order across **Bills**, and must build the same rows, and it checks that a **Session**'s usage waits for its missing move, and that no **Event** answers more than 5 statements, so the worst message's batch stays at 300. `packages/domain/tests/report.test.ts` checks what each **Event** adds.
- **The email Handler** is checked by `tests/email-handler.test.ts`, over a stand-in Resend that sends once per idempotency key, as Resend does. It feeds each **Event** twice, and checks a batch that fails after the send, Resend down, a claim too old to send again, the skips, the daily limit and the cap of 2 a message. `tests/invites.test.ts` checks that the emailed link joins the **Venue**, and that no stored row or queue message holds the token. `tests/invite-seal.test.ts` checks the seal.
- **The cleanup Handler and the sweep** are checked by `tests/cleanup.test.ts`, with two **Venues** that played, paid and failed a message: only the deleted one is erased, twice changes nothing, a run deletes at most 20 rows a table, and a late row is still erased. `tests/delete-venue.test.ts` checks the mark.
- **Demo venues** are checked by `tests/demo.test.ts` (creating one, its Board, its history and its limits) and `tests/demo-expiry.test.ts` (cron deletes an expired one in the **Owner**'s name and signs the visitor out, keeps one with time left or one its `VenueObject` says is real, changes nothing the second time, and deletes at most 5 a run, the longest expired first).
- **The operator page** is checked by `tests/operator.test.ts`: 404 for everyone but an **Operator**, the list, and replay, including that replaying a message already handled changes nothing.
- **Sending Events** is checked by `tests/send-events.test.ts`, over a stand-in queue that keeps each message as JSON and can refuse sends. It checks the order, the 64 KB split, the limits of one alarm, a refused send, a send repeated after the object stopped, a **Demo venue**, cron's wake and the migrations' backlog.
- **Log lines** are checked by `tests/wide-event.test.ts`. The test app writes each request's line, and the stand-in `VenueObject` each call's line, as the Worker and the object do. It checks the route, the status, the User, the **Venue**, the correlation ID shared by the request and its **Command**, the **Events** written, a refusal, a defect, and that no line carries an email address, a token or a cookie.
- **The live Board** runs through the same app. Opening `/board/live` runs the Worker's checks, then the stand-in object's: it accepts a stand-in socket that records what it was sent and how it closed, where Cloudflare would answer 101. `hibernate()` drops the object's memory, and `statements` lists every SQL statement it ran, to check what a call read.

Why not `@cloudflare/vitest-pool-workers`: version 0.23 needs Vitest 4, and Vite+ 1.9 ships Vitest 5. Alchemy also declares the Worker's bindings in code, so the pool would need them described a second time. The Node harness runs in `vp run ready` and CI with nothing else to start.

What it doesn't prove: that workerd's storage, alarms and RPC behave like the stand-ins. Check those with `vp run dev` before merging a change to them. Revisit when `vitest-pool-workers` supports the Vitest that Vite+ ships.

## Cloudflare Free budget

| Limit (Free) | Our usage | Notes |
| --- | --- | --- |
| 100,000 Worker requests a day | A busy venue: a few thousand | Opening a **Board** socket is one Worker request. WebSocket messages are not Worker requests. |
| 10 ms CPU per request | Pricing and policy are small, pure functions. An **Override** of a **Session**'s times prices it once more, and can't move a time more than 24 hours. | Building a **Board** with 30 playing **Tables** and their estimates takes about 1.6 ms in Node, and a **Command** that changes the **Board** builds it once for its push. In production a warm request's median is 4 to 9.5 ms, with a max up to 17 ms. A new isolate or woken `VenueObject` costs 58 to 90 ms. See [CPU time](#cpu-time). |
| Queues: 10,000 operations a day, which is about 3,300 delivered messages, counted per 64 KB | One message per alarm, not per event: every **Command** within 10 seconds of the first shares it, up to 64,000 bytes and 50 **Events**. The 50 keeps a consumer call inside 10 ms of CPU (see [Reports](#reports)). It splits only an alarm with more than 50 **Events**, such as a backlog of 10,000 **Events**, which takes 200 messages, 600 operations, where 64 KB alone would take 50 to 100. A busy night of about 700 **Commands**, mostly a minute or more apart, sends at most about 700 messages, about 2,100 operations, so about 4 busy **Venues** fit. A failed send costs a retry, 1 minute and then longer apart. | Messages are kept for 24 hours on Free. If queue operations come near the limit, a longer wait than 10 seconds packs more **Commands** into a message, at the cost of later **Receipts** and reports. Each retry of a failed message is one more read. A dead letter costs a write, a read and a delete on `qulo-events-dlq`, and a replay costs a message on `qulo-events`. |
| D1: 5 million rows read and 100,000 rows written a day, 500 MB per database | Read models and receipts, and the consumer's own rows. The `reports` **Handler** writes about 3,000 rows for a busy night, and a day's report reads a few hundred, a month a few thousand: see [The report pages](#the-report-pages). The `receipts` **Handler** writes about 500, and opening a **Receipt** reads a handful: see [Receipts](#receipts). A message that no **Handler** wants costs nothing. Otherwise it costs one read of its `handled_events` rows, and per **Handler** one batch with a `handled_events` row per **Event** it handled. A failed try writes one row, a dead letter one more, and a try that works after failing deletes it. The operator page reads at most 51 rows, a replay writes one. | Venue data lives in Durable Objects, not D1. `handled_events` grows by one row per **Handler** and **Event** it wants. The consumer takes 5 messages a call, so it makes at most about 30 D1 queries, inside the 50 a Free invocation may make. A batch counts as one query, and a `reports` batch holds at most 300 statements. |
| Durable Objects: 100,000 requests a day, counting RPC calls, WebSocket upgrades, incoming WebSocket messages (20 messages count as 1) and alarms | One RPC per **Command**, and one per report opened, to learn today's **Business day**, one alarm per event flush, and one more for each 200 **Events** of a long outbox. Cron wakes only the **Venues** D1 lists, at most 20 a run every 15 minutes: one RPC and one alarm each, until their outbox is empty. With none listed, cron costs no Durable Object request. Deleting an account makes one RPC per **Venue** the **User** leaves, at most 20 a request. The live **Board** adds one request per socket opened, and the tablets' pings: 3 tablets pinging once a minute for a 12-hour night send 2,160 messages, at most 108 requests, if auto-answered pings count at all. Polling made 2,160 requests a day for the same 3 tablets. | Tablets send **Commands** over HTTP and only `ping` on the **Board** WebSocket. Outgoing messages are free. |
| Durable Objects: 13,000 GB-s of duration a day | Objects sleep between **Commands**, and **Board** sockets hibernate. Pings are auto-answered without waking the object. | Never keep an object awake with timers. The `VenueObject` never pushes on a timer. |
| Durable Objects SQLite: 5 million rows read and 100,000 rows written a day, 5 GB stored per account | A night of play writes a few hundred rows per venue. Building a **Board** of 30 playing **Tables** and 10 **Packages** reads an estimated 260 rows. A busy night of about 240 **Board**-changing **Commands** (120 starts, 120 stops) builds it 240 times, and about 30 cold reconnects build it 30 more: about 70,000 rows a day, 1.4% of the limit. A warm read reads about 3 rows, for `can()`. | Before #22, 3 tablets polling every 60 seconds read about 540,000 rows a day, so about 9 busy **Venues** fit. Now about 70 fit. The figures are estimates from the queries: the local runtime doesn't report rows read. |
| Resend: 3,000 emails a month, 100 a day | Magic links, at most 80 a day, and invites, at most 20 | **Demo venues** send nothing. |
| Static Assets | Free, unlimited |  |
| Cron Triggers: 5 per account | 1: every 15 minutes, 96 runs a day. It wakes the **Venues** with old unsent **Events** and sweeps deleted **Venues**. | A run with nothing listed is two D1 reads. A sweep writes at most 680 rows. |

## CPU time

Measured on production on 11 December 2026, between 21:47 and 22:25 UTC (#24). The Worker ran commit `f125e2b` until 21:50:21 and `6765baa` (#71, Move a Session) after it. Neither changed sign-in or Create Venue, so their runs are counted together.

**Warm requests now fit, cold ones don't.** Measured again on 12 December 2026, after [#74](https://github.com/ahargunyllib/qulo/issues/74) and [#75](https://github.com/ahargunyllib/qulo/issues/75). Every warm path's median is under 10 ms in both the Worker and the `VenueObject`, but the Worker's max still reaches 10 to 17 ms. The first request in a new isolate, and the first call to a woken `VenueObject`, still cost 58 to 90 ms. Opening a **Board** WebSocket often lands on a new isolate, so it pays that too. Every invocation still ended `ok`: Cloudflare didn't stop any of them for CPU. See [What is left](#what-is-left).

### Method

- `wrangler tail --format json` on the production Worker. Each invocation reports `cpuTime` and `wallTime` in whole milliseconds. The Worker and the `VenueObject` are separate invocations, each with its own `cpuTime` and its own limit, so the table lists both.
- Workers Logs keeps the same numbers. The `wrangler` login used here couldn't query them: its token has no Workers Observability scope.
- A real Chrome, driven by `agent-browser`, sent the requests with `fetch` from the app's own page, about 0.4 s apart. Bot Fight Mode blocks plain scripted clients.
- One test **Venue**, "CPU check hall", with one **Table type** and 30 **Tables**, owned by `cpu-check-owner@example.com`. The account signed in through real **Magic links**: we put rows with known tokens in D1's `magic_links`, then redeemed them through the API. Afterwards the **Venue** and the account were deleted through the app's own delete flows.
- "3 Boards open" means three **Board** WebSockets were connected, so each **Command** that changes the **Board** also built it and pushed it. The `VenueObject` builds it once and sends the same text to every socket.
- `wrangler tail` dropped about 1 event in 5 when requests came this close together. _n_ is the number of events that arrived. With _n_ near 10, the max is the p99.
- "After idle" is one request sent after 200 seconds with no requests, long enough for Cloudflare to evict an idle `VenueObject`. It is a single sample per path.

### Numbers

CPU time in ms, median / max. Worker and `VenueObject` are separate invocations.

| Path | n | Worker | `VenueObject` | After idle: Worker / `VenueObject` |
| --- | --- | --- | --- | --- |
| Send magic link | 15 | 9 / 77 | – | – |
| Redeem magic link | 17 | 8 / 11 | – | – |
| Read the auth session (`GET /api/auth/me`) | 20 | 4 / 9 | – | 87 / – |
| Create Venue, 30 **Tables** | 10 / 11 | 10.5 / 14 | 73 / 78 | Each is a new `VenueObject` |
| Delete Venue | 10 / 11 | 11.5 / 89 | 12 / 16 | – |
| Read Board, 0 playing | 10 | 10 / 12 | 2 / 9 | 86 / 10, and 83 / 46 |
| Read Board, 30 playing | 11 | 15 / 29 | 6 / 20 | – |
| Open the **Board** WebSocket | 16 / 14 | 53 / 105 | 5 / 17 | 13 / 49 |
| Start an Open session, no **Board** open | 7 | 8 / 14 | 5 / 7 | 23 / 61 |
| Start an Open session, 3 **Boards** open | 9 | 8 / 12 | 8 / 11 | – |
| Start a **Package session**, 3 **Boards** open | 10 | 10 / 15 | 15 / 22 | – |
| Stop a **Session**, 3 **Boards** open | 37 | 7 / 12 | 10 / 18 | 17 / 57, no **Board** open |
| Move a **Session**, 3 **Boards** open | 9 | 8 / 12 | 12 / 18 | – |
| Reserve a **Table**, no **Board** open | 5 | 10 / 13 | 3 / 3 | 51 / 55 |
| Reserve a **Table**, 3 **Boards** open | 11 | 10 / 15 | 6 / 9 | – |
| Clear a reservation, 3 **Boards** open | 6 | 6.5 / 8 | 5 / 11 | – |
| Save **Rate rules**, 50 **Time windows** | 6 | 11.5 / 13 | 3 / 7 | – |
| Save **Rate rules**, 50 **Time windows** and 10 **Special dates** | 10 | 12.5 / 17 | 4 / 12 | – |
| Add a **Special date**, 24 **Time windows** | 9 | 11 / 17 | 7 / 11 | – |

**Send magic link** ran without Resend: production has no `RESEND_API_KEY`, so it did the guard, both D1 counts and the insert, then answered 503 instead of calling Resend. Calling Resend adds one `fetch`, which is mostly waiting, not CPU.

**Spikes inside the runs** are new Worker isolates: 77 ms on a Send magic link and 89 ms on a Delete Venue, each with a wall time two to three times longer than its neighbours. The first requests of the test, `/api/health` and `/api/auth/me`, cost 41 and 39 ms.

**Opening a Board WebSocket** cost the Worker 48 to 105 ms on 10 of 16 tries, and 7 to 19 ms on the rest. We don't know why yet. [#75](https://github.com/ahargunyllib/qulo/issues/75) has two guesses to test: each WebSocket lands on a new isolate, or the Worker stays in the socket's path.

**The push.** Building the **Board** for 30 **Tables** and sending it to 3 sockets adds about 3 ms to a **Command** in the `VenueObject`: start Open session 5 ms without a **Board** open, 8 ms with 3.

### Numbers after #74

Measured on 12 December 2026 between 11:50 and 12:20 UTC, on commit `181a970` (#125). The method is the same as above, except for the **Venue**: a Demo venue from "Try the demo", grown to 36 **Tables** with 30 playing and no **Board** open. Cron deletes it when the demo ends. We ran the set three times. CPU time in ms, median / max: a range gives the lowest and highest of the three runs, and `n` is for the first run. The after-idle column and the clear-reservation row are from the first run only.

| Path | n | Worker | `VenueObject` | After idle: Worker / `VenueObject` |
| --- | --- | --- | --- | --- |
| Read the auth session (`GET /api/auth/me`) | 14 | 5–8 / 7–21 | – | 58, and 206 / – |
| Read Board, 30 playing | 15 / 15 | 9–12 / 13–25 | 6–7 / 9–24 | 77 / 86, and 75 / 90 |
| Open the **Board** WebSocket | 15 / 8 | 65–85 / 150–244 | 6–7 / 16–26 | 80 / 90 |
| Start an Open session, no **Board** open | 7 / 6 | 8–12 / 13–18 | 4 / 8–13 | 76 / 64 |
| Stop a **Session**, no **Board** open | 15 | 9–12 / 13–19 | 5–6 / 8–9 | – |
| Reserve a **Table**, no **Board** open | 6 / 7 | 9.5–10 / 11–16 | 3–4 / 5 | – |
| Clear a reservation, no **Board** open | 9 / 8 | 9 / 10 | 3 / 4 | – |

The first request after the deploy, a `GET /api/auth/me` on a new isolate, cost 78 ms, and the first Board read on the woken `VenueObject` 108 ms.

**Opening a Board WebSocket** is two kinds of invocation. On 7 of 15 tries the Worker spent 8 to 26 ms, with about 170 ms of wall time. On the other 8 it spent 65 to 244 ms, with 400 to 600 ms of wall time: a new isolate. A WebSocket can't share the page's HTTP/2 connection, so the browser opens a new one, which can reach a machine where the Worker isn't loaded yet. The Worker isn't in the socket's path after the handshake. In `alchemy dev` the whole connect, Worker and `VenueObject`, costs about 5 ms.

### Profile of a warm request

On 12 December 2026 we profiled warm requests in `alchemy dev` with the V8 inspector (#74). In `alchemy dev` the Worker and the `VenueObject` share one isolate, so each number below is their total busy time. That is about a third of what production reports for the same path.

| Path                               | Before | After #74     |
| ---------------------------------- | ------ | ------------- |
| Read Board, 30 playing             | 6.6 ms | 3.5 to 4.4 ms |
| Start and Stop a **Session**, each | 4.6 ms | 3.8 to 4.0 ms |
| `GET /api/auth/me`                 | 1.4 ms | 1.4 ms        |

What it found and what changed:

- **Tracing was most of it.** `Cloudflare.Telemetry` installed a hook that ran on every step of every Effect, sampled or not: about 4 of the 6.6 ms of a Board read. The Worker no longer provides it. Nothing read the traces. Workers Logs stays on through `observability.logs` on the Worker, and the wide event lines carry the fields we use (see [Observability](#observability)).
- **The Board went through Schema twice.** The Worker decoded the `VenueObject`'s encoded **Board** and `HttpApi` encoded it again, about 0.3 ms for 30 playing **Tables** in Node. The Board's encoding is its JSON, so the Worker now sends the `VenueObject`'s answer as it came. A test in `demo.test.ts` checks that the two encodings stay equal.
- **What is left** is spread thin: the Effect runtime, D1's own binding code (about 0.5 ms a Board read, in workerd's `withSpan`), `JSON.stringify` of the answer, and the log line. In the `VenueObject`, the time zone lookups in `splitByTimeWindows` cost about 0.2 ms for 30 **Sessions**.

### Profile of a first request

Profiled in `alchemy dev` the same way, on a new isolate (#75). One sample per path, so each number is rough.

- **A new isolate.** The first `GET /api/auth/me` cost about 28 ms of busy time locally, and 23 ms of that came before its first D1 query. Alchemy builds the Worker's whole layer stack on the first event of an isolate, so that request pays for building every **Handler** group of the `HttpApi`, its router of about 100 routes, every layer, and the first run of code that V8 hasn't compiled yet. No single part is over 3 ms. The route table for the log line walked every schema with `HttpApi.reflect`. It now reads each endpoint's method and path, which costs about 1.2 ms on a new isolate.
- **A woken `VenueObject`.** The first Board read cost about 22 ms of busy time locally. The reads inside its transaction from cold storage took about 6 ms, building the **Board** about 5 ms, and alchemy's object setup about 2 ms. The migration runner took about 0.2 ms. A woken object now checks with one read that it has every migration in the bundle and skips the runner. A new object, from Create Venue or a demo, still runs them all.

### What is left

- **A new isolate or a woken `VenueObject`** costs 58 to 206 ms in the Worker and 64 to 108 ms in the `VenueObject` in production, against a 10 ms limit. Most of it is building the Worker's layers and router, and the `VenueObject`'s, on the first event, and compiling the code that runs for the first time. Cutting it far would mean building each `HttpApi` group only when a request needs it, which changes how `worker.ts` builds its layers.
- **Opening a Board WebSocket** pays the new-isolate cost about half the time, for the reason above.
- **The Worker's warm requests** cost 8 to 12 ms at the median on a **Venue** route and up to 25 ms, so a warm median can still go over the 10 ms limit. What's left is the Effect runtime, alchemy's per-event bridge, D1's binding code and three D1 reads: the auth session, the membership and the **Venue**'s facts. The `VenueObject` checks the membership again from its own tables. Dropping the Worker's check would change the two-layer permission check, so that is a design decision, not a performance fix.

### Measure again

1. Sign `wrangler` in to the Cloudflare account with the `workers_tail` scope: `wrangler login`, then `wrangler whoami`.
2. Find the Worker's script name: `qulo-worker-prod-<suffix>`, on the Workers page of the dashboard.
3. Run `wrangler tail <script> --format json > tail.jsonl`. It records the Worker and the `VenueObject`, with `cpuTime` on each line. It includes request headers and IP addresses, so keep the file out of the repository.
4. From a signed-in browser on the app, send each request at least 10 times, about 0.4 s apart. Use a test **Venue** and `@example.com` accounts, and delete both afterwards.

Workers Logs keeps the same `cpuTime` for every invocation, because `invocationLogs` is on in `worker.ts`. To query it with the API instead of tailing, use a token with Workers Observability read access.

### Not measured yet

- **Google sign-in callback.** Production has no `GOOGLE_CLIENT_ID`, so the callback answers that Google sign-in is unavailable.
- **Sending the Magic link email** through Resend, for the same reason. Only the `fetch` to Resend is missing.
- **The queue consumer and the alarm.** No outbox flush ran during the test, and the consumer had no **Handlers** to run. One alarm, a `VenueObject` with nothing to send, used 2 ms. An alarm that sends 200 **Events** took 1 to 2 ms in Node, with the in-memory stand-ins, so it isn't measured in workerd yet.
- **A busier Venue.** One **Table type**, 30 **Tables**, 1 **Package**, 10 **Special dates**. A **Venue** at the setup limit of 100 **Tables** costs more on every **Board** read and push.
- **Measuring again after the fixes**, and in CI. There is no automatic check yet.

## Later (not v1)

- Preview environments per pull request.
- Shared-tablet PIN switching between cashiers.
- Split bills.
- Owners with more than one **Venue**.
- Rebuilding read models by replaying the event log. The same replay would resend **Events** that the queue dropped after its 24 hours.
- Privacy-friendly counts of page views and demo starts.
