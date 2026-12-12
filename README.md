# Qulo

Qulo runs a billiard hall from a tablet. A cashier taps a table to start the clock, adds food and drinks to its Bill, and takes payment when the players stop. The Bill works out day and night rates, Packages and table moves by itself. The owner sets up tables, rates, the menu and staff, and reads the next morning's report.

**[Try the demo →](https://qulo.ahargunyllib.dev/)** No sign-up. You get a hall that is already busy, with two weeks of sales behind it, for 24 hours.

Qulo is a real, free SaaS: anyone can sign up and run their hall on it. It is also a portfolio project: an event-driven system written in Effect from end to end, that runs on Cloudflare's Free plan.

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
- **It fits the Free plan.** Every path is checked against its limits: 10 ms of CPU per request, the daily Durable Object, D1 and queue budgets. See the [budget](./docs/architecture.md#cloudflare-free-budget).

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

## Docs

| Doc | What it answers |
| --- | --- |
| [GLOSSARY.md](./GLOSSARY.md) | What we call things. Read this first. |
| [docs/product.md](./docs/product.md) | Who it is for, what it does and what it doesn't do |
| [docs/architecture.md](./docs/architecture.md) | The stack, the runtime, the data model, the Events and the Free plan budget |
| [docs/roadmap.md](./docs/roadmap.md) | The milestones and their exit criteria |
| [docs/adr/](./docs/adr/) | Decisions that are hard to reverse, and why we made them |
| [docs/engineering/](./docs/engineering/) | Runbooks: releases, dead letters, the Google consent screen |

Status: M5, demo and launch. See the [roadmap](./docs/roadmap.md).
