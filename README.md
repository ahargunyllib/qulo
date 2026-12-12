# Qulo

[![CI](https://github.com/ahargunyllib/qulo/actions/workflows/ci.yml/badge.svg)](https://github.com/ahargunyllib/qulo/actions/workflows/ci.yml) [![Demo](https://img.shields.io/badge/demo-qulo.ahargunyllib.dev-0b6b3f)](https://qulo.ahargunyllib.dev/)

Qulo runs a billiard hall from a tablet. A cashier taps a table to start the clock, adds food and drinks to its Bill, and takes payment when the players stop. The Bill works out day and night rates, Packages and table moves by itself. The owner sets up tables, rates, the menu and staff, and reads the next morning's report.

**[Try the demo →](https://qulo.ahargunyllib.dev/)** No sign-up. You get a hall that is already busy, with two weeks of sales behind it, for 24 hours.

Qulo is a real, free SaaS: anyone can sign up and run their hall on it. It is also a portfolio project: an event-driven system written in Effect from end to end, that runs on Cloudflare's Free plan.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/board-dark.png">
  <img src="docs/images/board-light.png" alt="The Board of the demo hall: Table 1 playing for 1 hour 35 minutes with a Bill of Rp114,750 so far, Table 3 on a 2-hour Package ending soon, Tables 2 and 4 free, and Table 8 reserved">
</picture>

## Who uses it

| Who | Where | What they do |
| --- | --- | --- |
| Cashiers | A tablet at the counter | Start, move and stop Sessions, add Orders, take payment, sell at the counter |
| Owners | Any browser | Set up Tables, rates, Packages, the Menu and Venue settings, invite staff, read reports |
| Staff with a custom Role | A tablet or a phone | Whatever their Role's Permissions allow, such as a floor lead who may give discounts and fix times |
| Customers | Their phone | Open the Receipt from the QR code on a paid Bill, with no sign-in |

Two cashiers on two tablets see the same Board, live. The Owner is the one built-in Role. Every other Role is a list of Permissions that each hall makes for itself ([ADR 0006](./docs/adr/0006-custom-roles-with-a-built-in-owner.md)).

## Screenshots

These come from the demo hall, which "Try the demo" creates.

**A Bill.** Table 6 played 2 h 6 min. The hall rounds table time up to 15 minutes, so 2 h 15 min is billed at the night rate, and the Bill shows how. Rounding, service charge and tax are each hall's Venue setting.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/bill-dark.png">
  <img src="docs/images/bill-light.png" alt="The Bill of Table 6 awaiting payment: table time Rp101,250, two drinks and noodles, total Rp155,250, with buttons to give a discount and take payment">
</picture>

**Rates.** Each Table type has an hourly rate for every minute of the week, split into Time windows. A Special date, such as a public holiday, replaces the week's windows for that Business day.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/rates-dark.png">
  <img src="docs/images/rates-light.png" alt="The Rates page for the Regular Table type: Rp35,000 an hour from 10:00 to 18:00 and Rp45,000 an hour from 18:00 to 10:00 the next day">
</picture>

**Reports.** Revenue counts on the Business day a Bill closes. Queue Handlers build the reports from the Venue's Events, so the Board never waits for them.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/reports-dark.png">
  <img src="docs/images/reports-light.png" alt="The report for the last 7 days: Bills, total, tips, owed, collected, Corrections and hours played for each Business day">
</picture>

## How it works

One Cloudflare Worker serves the web app, the API, the queue consumer and the cron jobs.

```mermaid
flowchart TB
  tablet["Tablets and phones<br/>effect/ui web app"]
  api["Worker: HTTP API<br/>effect/http-api"]
  venue[("VenueObject<br/>one Durable Object per Venue<br/>SQLite: state + Event log")]
  queue[["Queue: qulo-events"]]
  consumer["Worker: queue consumer<br/>reports · receipts · email · cleanup"]
  d1[("D1<br/>users · memberships · reports · receipts")]
  cron["Worker: cron, every 15 min<br/>resend · sweep · expire demos"]

  tablet -- "Commands" --> api
  api -- "RPC" --> venue
  tablet <-. "live Board over WebSocket" .-> venue
  venue -- "alarm sends unsent Events" --> queue
  queue --> consumer
  consumer --> d1
  api -- "reads reports, receipts" --> d1
  cron -- "wakes, expires demos" --> venue
```

- **Each Venue is one Durable Object.** Every write to a Venue is a Command that its `VenueObject` handles one at a time, so two cashiers can never start the same table twice. It writes the new state and the Events that describe the change in one SQLite transaction ([ADR 0002](./docs/adr/0002-one-durable-object-per-venue.md)).
- **The Event log is the outbox.** An alarm sends unsent Events to a queue. Handlers build the daily reports, store Receipts, send invite emails and clean up deleted Venues. Each Handler gives the same result when it sees an Event twice ([ADR 0003](./docs/adr/0003-event-log-as-outbox-with-queues.md)).
- **The Board is live.** Every tablet in the hall holds a WebSocket to the Venue's object and sees each change as it happens.
- **Every business rule is a Venue setting.** Rounding, tax, service charge, the Business day cutoff and the rest are each hall's choice, with a suggested answer in setup ([ADR 0008](./docs/adr/0008-every-business-rule-is-a-venue-setting.md)).
- **Nothing is edited in place.** A paid Bill changes only through a Correction, with a Permission, a reason and an Event ([ADR 0009](./docs/adr/0009-overrides-and-corrections.md)).

## The path of a Command

What happens when a cashier taps Start on a free Table:

```mermaid
sequenceDiagram
  participant T as Tablet
  participant W as Worker
  participant V as VenueObject
  participant Q as Queue
  participant H as Handlers
  participant D as D1

  T->>W: POST: start a Session on Table 2
  W->>D: auth session, Member and Role
  W->>V: RPC: the Command, the actor, a correlation ID
  V->>V: can(actor, action, resource)
  V->>V: one transaction: new state + Events + alarm in 10 s
  V-->>W: the result
  W-->>T: 200
  V--)T: the new Board, to every tablet that has it open
  Note over V,Q: up to 10 s later, one alarm for every Command in that time
  V->>Q: unsent Events, in messages of up to 64 KB
  V->>V: mark them sent
  Q->>H: a batch of Events
  H->>D: report rows + (handler, event_id), in one batch
```

- **One Command at a time per Venue.** The `VenueObject` is the only writer, so there are no locks and no race between two tablets.
- **State and Events can't disagree.** They are written in the same SQLite transaction, and so is the alarm that sends the Events on.
- **At least once, safely.** If the object stops after the queue took a message but before it marked the Events sent, the next alarm sends them again. Each Handler records the Events it has seen, in the same D1 batch as its own writes, and skips a repeat.
- **Failures land somewhere.** A message that fails 5 times goes to a dead-letter queue. Its consumer stores it in D1, and an operator replays it from a hidden page ([dead letters](./docs/engineering/dead-letters.md)).
- **Permissions are data.** `can()` in `packages/domain` checks a Permission, never a Role name. It is a pure function, tested with tables of cases.

## On the Free plan

Every path is checked against the Free plan's limits: 10 ms of CPU per invocation, and the daily Durable Object, D1 and queue budgets ([budget](./docs/architecture.md#cloudflare-free-budget)).

CPU time was measured on production with `wrangler tail`, on a demo hall with 36 Tables and 30 playing. The median of three runs, in ms:

| Path                              | Worker    | `VenueObject` |
| --------------------------------- | --------- | ------------- |
| Read the Board, 30 Tables playing | 9 to 12   | 6 to 7        |
| Start a Session                   | 8 to 12   | 4             |
| Stop a Session                    | 9 to 12   | 5 to 6        |
| Reserve a Table                   | 9.5 to 10 | 3 to 4        |

Warm requests fit, or come close. A new isolate or a woken `VenueObject` still costs 58 to 206 ms on its first call, and Cloudflare stopped none of them. The method, every number and what is left are in [CPU time](./docs/architecture.md#cpu-time).

## Stack

- **Effect 4** end to end: `effect/http-api` for the API and its typed client, `effect/sql` for SQLite and D1, and `effect/ui` for the web app ([ADR 0001](./docs/adr/0001-effect-alchemy-cloudflare-free.md)).
- **Cloudflare Workers**: one Worker with Static Assets, Durable Objects with SQLite, D1, Queues, Cron Triggers and Turnstile.
- **Sign-in** with Google or a Magic link, written in Effect ([ADR 0004](./docs/adr/0004-google-and-magic-link-sign-in.md)). Email goes through Resend.
- **Alchemy 2** for infrastructure as code. Every green push to `main` deploys production ([releases](./docs/engineering/releases.md)).
- **pnpm** monorepo on **Vite+** (`vp`): Oxlint, Oxfmt, tsgo, knip, Vitest and Changesets.

## Run it

```sh
pnpm install
pnpm exec vp run ready        # format, lint, types, unused code and tests
pnpm --dir apps/api run dev   # builds the web app, then alchemy dev on http://localhost:3200
```

Locally, "Try the demo" works without any keys. Google sign-in and email need their secrets.

| Path | Contains |
| --- | --- |
| `apps/api` | The one Worker: HTTP API, `VenueObject` Durable Object, queue consumer, and `alchemy.run.ts` |
| `apps/web` | The `effect/ui` web app, which the Worker serves as Static Assets |
| `packages/domain` | Schemas, Events, pricing, policy and the Business day. Pure, with no I/O |
| `packages/api` | The `HttpApi` definition shared by `apps/api` and `apps/web` |

## Docs

| Doc | What it answers |
| --- | --- |
| [GLOSSARY.md](./GLOSSARY.md) | What we call things. Read this first. |
| [docs/product.md](./docs/product.md) | Who it is for, what it does and what it doesn't do |
| [docs/architecture.md](./docs/architecture.md) | The stack, the runtime, the data model, the Events and the Free plan budget |
| [docs/roadmap.md](./docs/roadmap.md) | The milestones and their exit criteria |
| [docs/adr/](./docs/adr/) | Decisions that are hard to reverse, and why we made them |
| [docs/engineering/](./docs/engineering/) | Runbooks: releases, dead letters, the Google consent screen |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | How to set up, make a change and open a pull request |

Status: M5, demo and launch. See the [roadmap](./docs/roadmap.md).

## License

[MIT](./LICENSE). To report a vulnerability, see [Security](./SECURITY.md).
