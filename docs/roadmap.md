# Roadmap

Each milestone ships to production. Don't start the next one until the current one's exit criteria hold on the deployed site, on the Free plan.

From M2 onward, every **Command** writes its **Events** to the outbox, even before M4 adds the consumers. That way the event log is complete from the first **Session** ever played.

## M0: Foundation

- ~~pnpm monorepo on Vite+ with the same toolchain as `padukan`: `apps/api`, `apps/web`, `packages/domain`, `packages/api`.~~ Done. `packages/domain` starts with the **Business day** rule.
- ~~`AGENTS.md`, Changesets, and the release workflow. Add the changeset item back to the pull request template.~~ Done.
- ~~CI `Ready` job: format, lint, types, unused code and tests.~~ Done. Add `Ready` to the required checks in the "All In One" ruleset once it has run on `main`.
- ~~`apps/api/alchemy.run.ts`: one Worker, Static Assets, D1, the `VenueObject` class, the `qulo-events` queue and its dead-letter queue.~~ Done. The queue consumer only logs until M4.
- ~~Deploy workflow: deploy after CI passes on `main`, and roll back with `workflow_dispatch`.~~ Done. It can't call `/api/health` afterwards, because Bot Fight Mode blocks GitHub's runners (see [Releases](./engineering/releases.md#check-a-deploy)).
- ~~Check and record the Free plan limits for Durable Objects with SQLite and for the Rate Limiting binding.~~ Done: see the [Free budget](./architecture.md#cloudflare-free-budget). The docs don't say whether the Rate Limiting binding works on Free, so M1 finds out.
- ~~**Exit:** `qulo.ahargunyllib.dev` serves a placeholder page and `/api/health`, deployed by CI.~~ Done on 11 December 2026.

## M1: Venue and sign-in

- Google sign-in and magic links through Resend, with Turnstile and rate limits ([ADR 0004](./adr/0004-google-and-magic-link-sign-in.md)).
- Create a **Venue**. Invite **Members** as **Admins** or **Cashiers**. Accept an **Invite**.
- The `can()` policy and its table of tests ([ADR 0005](./adr/0005-authorization-policy.md)).
- Venue settings: time zone, business day cutoff, rounding step, minimum charge, tax and service charge.
- Delete a **Venue**. Delete an account.
- **Exit:** two real people sign in, one invites the other as a **Cashier**, and the **Cashier** can't open settings.

## M2: Board

- **Table types**, **Tables**, **Rate rules** and **Packages**.
- Start, move and stop **Open** and **Package sessions**. Reserve a **Table**.
- The pricing engine in `packages/domain`, with tests for window splits, rounding, minimum charge, packages and moves.
- The live **Board** over WebSockets from the `VenueObject`.
- Every **Command** writes **Events** to the outbox.
- Measure CPU time per request against the 10 ms limit.
- **Exit:** two tablets show the same **Board** within a second, and two people can't start the same **Table** at the same time.

## M3: Orders and checkout

- **Menu items** and categories, with the available toggle.
- Add and void **Orders**.
- The **Bill**: segment lines, orders, discount, service charge and tax.
- Record the **Payment**. Paid **Bills** can't change.
- **Exit:** a **Session** with a table move and food orders checks out with the right total.

## M4: Events and reports

- The alarm sends events to `qulo-events`. Cron resends any that were missed.
- The consumer, the `handled_events` table and the dead-letter queue. Cloudflare never drains a dead-letter queue, so its consumer stores each failed message in D1 for a person to inspect and replay.
- Handlers: `reports`, `receipts`, `email` and `cleanup`.
- **Receipt** page with print styles and a QR code.
- Report pages for revenue, table usage and best sellers, per **Business day**.
- CI check that merged event schemas never change.
- **Exit:** the morning after a test night, the reports match the paid **Bills**, and replaying a queue message changes nothing.

## M5: Demo and launch

- "Try the demo": a **Demo venue** with seed data and history, deleted after 24 hours.
- The landing page at `/`.
- Privacy Policy and Terms pages.
- The Google OAuth consent screen with the homepage and privacy policy links.
- A README that tells the story: what Qulo is, the demo link, and the architecture in one picture.
- **Exit:** a reviewer goes from the landing page to starting a **Session** in under 10 seconds, on a phone and on a tablet.

## Later

See [architecture: later](./architecture.md#later-not-v1).
