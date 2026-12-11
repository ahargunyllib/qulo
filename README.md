# Qulo

Qulo runs a billiard hall from a tablet. Cashiers start and stop tables, add food and drinks, and check out. The bill handles day and night rates and table moves on its own. Admins set up tables, rates, the menu and staff, and read the daily reports.

Qulo is a real, free SaaS. Anyone can sign up and run their venue on it. It is also a portfolio project: an event-driven system written in Effect end to end, running on the Cloudflare Workers Free plan.

> Status: planning. Nothing is deployed yet. See the [roadmap](./docs/roadmap.md).

## Docs

| Doc | What it answers |
| --- | --- |
| [GLOSSARY.md](./GLOSSARY.md) | What we call things. Read this first. |
| [docs/product.md](./docs/product.md) | Who it is for, what it does, what it does not do |
| [docs/architecture.md](./docs/architecture.md) | Stack, runtime topology, data model, events, free-tier budget |
| [docs/roadmap.md](./docs/roadmap.md) | Milestones and their exit criteria |
| [docs/adr/](./docs/adr/) | Decisions that are hard to reverse, and why we made them |

## Stack at a glance

- **Effect 4** end to end: `effect/http-api` for the API, `effect/sql` for data, `effect/ui` for the web app ([ADR 0001](./docs/adr/0001-effect-alchemy-cloudflare-free.md)).
- **Cloudflare Workers Free plan**: one Worker with Static Assets, a Durable Object per venue with its own SQLite, D1 for shared data, and Queues for events.
- **Event-driven core**: every venue write goes through its Durable Object, which records domain events in the same transaction. Events reach consumers through a queue ([ADR 0002](./docs/adr/0002-one-durable-object-per-venue.md), [ADR 0003](./docs/adr/0003-event-log-as-outbox-with-queues.md)).
- **Alchemy 2** for infrastructure as code: `alchemy dev` locally and `alchemy deploy` to ship.
- **pnpm** monorepo on **Vite+** (`vp`): Oxlint and Oxfmt with Ultracite, tsgo, knip and Changesets. It is the same setup as `padukan`, `home` and `tuntas`.
