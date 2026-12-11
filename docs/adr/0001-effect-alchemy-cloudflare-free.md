# Effect end to end, on the Cloudflare Free plan, deployed with Alchemy

Qulo is written in Effect 4 from the database to the UI: `effect/sql`, `effect/http-api` and `effect/ui`. It runs on one Cloudflare Worker on the Free plan, with Durable Objects, D1 and Queues. Its infrastructure is defined with Alchemy 2. This is the same stack as `padukan`, `home` and `tuntas`, so the toolchain, CI and habits carry over. It also costs nothing, which matters for a free product. We accept the Free plan's limits, such as 10 ms of CPU per request. Moving to Workers Paid is a billing change, not a rewrite.

**Revisit when:** real venues regularly hit a Free plan limit, or Alchemy 2 blocks a release for more than a week.

## Considered Options

- **Bun, Postgres and a single server (the original PRD).** Simple, but it needs a paid server and a database host to run for free users. It also doesn't show the event-driven design on Cloudflare.
- **Hono, Drizzle and React.** Proven, but the goal is one Effect codebase with typed errors, services and a shared `HttpApi` client.
- **Wrangler instead of Alchemy.** Rejected for the same reason as in `padukan`: Alchemy 2 is Effect-native, so the infrastructure and the app share one model.

## Consequences

- `effect/ui` is experimental. `padukan` already uses it, and its workarounds apply here.
- Alchemy 2 is still in beta. Pin exact versions and upgrade on purpose.
