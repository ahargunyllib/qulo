# AGENTS.md

## Project

Qulo is a point of sale and table manager for billiard halls: a free, multi-tenant SaaS and a portfolio project. Before any design or scope decision, read [docs/product.md](docs/product.md), [GLOSSARY.md](GLOSSARY.md) and the ADRs in [docs/adr/](docs/adr/).

## Layout

| Path | Contains |
| --- | --- |
| `apps/api` | The one Worker: HTTP API, `VenueObject` Durable Object, queue consumer, and `alchemy.run.ts`. |
| `apps/web` | The `effect/ui` web app, which the Worker serves as Static Assets. |
| `packages/domain` | Schemas, Events, pricing, policy and the business day. Pure, with no I/O. |
| `packages/api` | The `HttpApi` definition shared by `apps/api` and `apps/web`. |
| `docs/` | Product, architecture, roadmap, ADRs, engineering runbooks, agent guides. |

How the parts talk is in [docs/architecture.md](docs/architecture.md). The order of work is in [docs/roadmap.md](docs/roadmap.md).

## Workflow

- `vp run ready` is the check: format, lint, types, unused code (knip) and tests. CI runs the same command.
- Every pull request has a changeset (`vp run changeset`, or `--empty`) and a Conventional Commits title: `type(scope)!: what changed`.
- Every green push to `main` deploys production. Merged D1 migrations (`apps/api/migrations`), merged VenueObject migrations (`apps/api/venue-migrations`) and merged Event versions (`apps/api/event-schemas`) are append-only. See [docs/engineering/releases.md](docs/engineering/releases.md).

## Code

- Effect 4 everywhere. Before writing Effect code, run `pnpm exec effect-solutions show <topic>...` for the relevant topics, and check `~/.local/share/effect-solutions/effect` for the v4 API. The Effect docs online mostly describe v3.
- Name things with the terms in `GLOSSARY.md`. Write "auth session" for a sign-in and "Session" only for play time.
- Every write to a Venue is a Command handled by its `VenueObject`, which writes state and Events in one transaction ([ADR 0002](docs/adr/0002-one-durable-object-per-venue.md), [ADR 0003](docs/adr/0003-event-log-as-outbox-with-queues.md)). A Venue write that skips the `VenueObject` is a design bug.
- Every permission check goes through `can()` in `packages/domain`. **Roles** are data, so check a **Permission**, never a **Role** name ([ADR 0006](docs/adr/0006-custom-roles-with-a-built-in-owner.md)).
- When a business rule could differ between **Venues**, make it a **Venue setting** with a suggested answer in setup, and test every answer. Don't hardcode one hall's rule ([ADR 0008](docs/adr/0008-every-business-rule-is-a-venue-setting.md)).
- Every after-the-fact fix is an **Override** or a **Correction**, with a **Permission**, a reason and an **Event**. Never edit a paid **Bill** or rewrite a recorded time in place ([ADR 0009](docs/adr/0009-overrides-and-corrections.md)).
- Every queue Handler must give the same result when it sees an Event twice.
- Money is whole rupiah in an integer. Percentages are whole basis points (11% is 1100). Time comes from the server clock and is stored in UTC. Convert to the **Venue**'s time zone only to split **Time windows**, find the **Business day** or show a time.
- Each request, `VenueObject` call, alarm, queue message and cron run writes one log line ([Observability](docs/architecture.md#observability)). Add a field with `WideEvent.annotate`, not `Effect.annotateLogsScoped`. Never log an email address, a token or a cookie.
- Model an absent value as `Option` in Effect code. At a JSON or SQL boundary it stays `null`: use `Schema.OptionFromNullOr`.
- Check every runtime path against the Cloudflare Free plan limits in [docs/architecture.md](docs/architecture.md), especially 10 ms of CPU per request and the daily queue operations.

## Decisions and issues

- Issues live in GitHub Issues on `ahargunyllib/qulo`. See [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) and [docs/agents/triage-labels.md](docs/agents/triage-labels.md).
- Record only decisions the owner made. An ADR drafted for an open decision carries `**Status:** proposed` until the owner accepts it.
- When a person corrects how you built something, apply the fix and add the reusable rule to this file in the same task. Domain vocabulary goes to `GLOSSARY.md`, and a decision goes to an ADR.
- Commits and pull requests carry the owner's authorship only: no `Co-Authored-By` trailer for an AI tool and no "Generated with" line. Put this rule in the brief of any session or subagent you start.
- Write pull request descriptions with [.github/pull_request_template.md](.github/pull_request_template.md).

## Agent skills

### Issue tracker

Issues live in GitHub Issues on `ahargunyllib/qulo`, used through the `gh` CLI. See [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md).

### Triage labels

The five default triage labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human` and `wontfix`. See [docs/agents/triage-labels.md](docs/agents/triage-labels.md).

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See [docs/agents/domain.md](docs/agents/domain.md).

## Writing

Write docs in plain English: short sentences, active voice, one term per concept, and the glossary's terms. Link with relative Markdown links.

<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+ release. Add a tool name to select part of the graph. For example, run `vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use `vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->
