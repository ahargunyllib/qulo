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
- The **Permissions** list and the `can()` policy, with its table of tests ([ADR 0006](./adr/0006-custom-roles-with-a-built-in-owner.md)).
- Create a **Venue**: its creator becomes the **Owner**, and setup asks every **Venue setting** known so far ([ADR 0008](./adr/0008-every-business-rule-is-a-venue-setting.md)). The `VenueObject` writes the D1 rows ([ADR 0007](./adr/0007-venue-object-writes-its-d1-rows.md)).
- Edit **Venue settings**. Later milestones add their own settings to setup and to this page.
- Make, edit and delete **Roles**. Invite **Members** with a **Role** and accept an **Invite**. The invite email went straight from the Worker through the `Mailer` until M4 moved it into the `email` **Handler**.
- Change a **Member**'s **Role**, remove a **Member**, and hand over the **Owner** **Role**.
- Delete a **Venue**, and its D1 rows straight away until M4 moved that into the `cleanup` **Handler**. Delete an account: an **Owner** must hand over the **Role** or delete the **Venue** first.
- **Exit:** two real people sign in, one invites the other with the starter Cashier **Role**, and the Cashier can't open settings.

## M2: Board

- **Table types**, **Tables**, **Rate rules**, **Special dates** and **Packages**. Saving **Rate rules** that leave a gap in the week is refused, with the uncovered times named.
- Start, move and stop **Open** and **Package sessions**. Reserve a **Table**.
- **Overrides** of a **Session**'s or **Segment**'s start and stop times.
- The pricing engine in `packages/domain`, with tests for window splits, **Special dates**, rounding, grace minutes, minimum charge, packages and moves, for every answer of every pricing **Venue setting**.
- The live **Board** over WebSockets from the `VenueObject`.
- Every **Command** writes **Events** to the outbox.
- Measure CPU time per request against the 10 ms limit.
- **Exit:** two tablets show the same **Board** within a second, and two people can't start the same **Table** at the same time.

## M3: Orders and checkout

- **Menu items** and categories, with the available toggle. **Payment methods**.
- Add and void **Orders**.
- The **Bill**: segment lines, orders, discount, service charge, tax and total rounding, for every answer of their **Venue settings**.
- **Overrides** of a **Line**, an **Order**'s price or quantity, and the **Minimum charge**.
- Record one or more **Payments**. Underpaid: a **Balance owed** or a **Write-off**. Overpaid: change or a **Tip**. Collect a **Balance owed** later.
- **Corrections** to a paid **Bill**: a refund, an extra **Payment**, a change of **Payment method** or a price fix ([ADR 0009](./adr/0009-overrides-and-corrections.md)).
- **Exit:** a **Session** with a table move and food orders checks out with the right total, and a **Correction** after payment shows on the **Bill** with its reason.

## M4: Events and reports

- The alarm sends events to `qulo-events`. Cron resends any that were missed.
- ~~The consumer, the `handled_events` table and the dead-letter queue. Cloudflare never drains a dead-letter queue, so its consumer stores each failed message in D1 for a person to inspect and replay.~~ Done: an **Operator** replays **Dead letters** from a hidden page ([ADR 0011](./adr/0011-operator-pages-are-a-platform-check.md), [Dead letters](./engineering/dead-letters.md)).
- Handlers: `reports`, `receipts`, `email` and `cleanup`. The `reports` **Handler** is done: it builds revenue, item sales, **Corrections** and table usage per **Business day** in D1 (see [Reports](./architecture.md#reports)). The `receipts` **Handler** is done: it stores each paid **Bill**'s **Receipt** and its history in D1 (see [Receipts](./architecture.md#receipts)). The `email` **Handler** is done: it sends the invite email from the **Event**, with the token sealed (see [Invite emails](./architecture.md#invite-emails)). The `cleanup` **Handler** is done: it erases a deleted **Venue**'s D1 rows, with cron's help (see [Deleting a Venue](./architecture.md#deleting-a-venue)).
- ~~**Receipt** page with print styles and a QR code.~~ Done: a public link with a token that is hard to guess ([ADR 0012](./adr/0012-a-receipt-is-a-public-link.md)).
- ~~Report pages for revenue, table usage and best sellers, per **Business day**. **Corrections** count toward the **Business day** the **Venue setting** chooses, and **Balances owed**, **Write-offs** and **Tips** show apart from sales.~~ Done: today's report, or any day or range of up to 31 days (see [The report pages](./architecture.md#the-report-pages)).
- ~~CI check that merged event schemas never change.~~ Done: a JSON Schema snapshot per **Event** version in `apps/api/event-schemas` (see [Releases](./engineering/releases.md#add-an-event-version)).
- **Exit:** the morning after a test night, the reports match the paid **Bills** and their **Corrections**, and replaying a queue message changes nothing.

## M5: Demo and launch

- ~~"Try the demo": a **Demo venue** with seed data and history, deleted after 24 hours.~~ Done: `POST /api/demo` creates one (#114), cron deletes it with its visitor (#115), and the landing page's button opens its **Board**, with a banner that says when it is deleted (#116). See [Demo venues](./architecture.md#demo-venues).
- ~~The landing page at `/`.~~ Done: what Qulo does, a still picture of the **Board**, "Try the demo" and "Sign in", and sign-in moved to `/sign-in`.
- ~~Privacy Policy and Terms pages.~~ Done: `/privacy` and `/terms`, public and printable, linked from the landing page and the sign-in page.
- The Google OAuth consent screen with the homepage and privacy policy links. The owner sets it up by hand: see [Google OAuth consent screen](./engineering/google-oauth.md).
- ~~A README that tells the story: what Qulo is, the demo link, and the architecture in one picture.~~ Done: the [README](../README.md).
- **Exit:** a reviewer goes from the landing page to starting a **Session** in under 10 seconds, on a phone and on a tablet.

## Later

See [architecture: later](./architecture.md#later-not-v1).
