# Releases

How a change gets from a branch to production, how it gets a version, and how to undo it.

## The flow

```text
branch → pull request → CI (Ready, Secret scan, PR title) → squash merge to main
  main → CI → deploy.yml: alchemy deploy --stage prod
  main → release.yml: update the "chore: version packages" pull request
         merge it → api@x.y.z tag + GitHub Release (deploys nothing new)
```

- **Every green push to `main` deploys production.** There is no staging and no approval.
- **A version marks what has shipped. It never decides what ships.** Merging the version pull request only bumps `version`, writes `CHANGELOG.md`, and creates tags.

| Workflow | Runs on | Does |
| --- | --- | --- |
| `ci.yml` | every pull request, every push to `main` | **Ready:** `vp run ready` (format, lint, types, unused code, tests, Event schemas) and the append-only check for migrations and Event schemas. **Secret scan:** TruffleHog over the full history. |
| `pr-title.yml` | pull request opened, edited or pushed | Checks the title format |
| `deploy.yml` | CI finishing green on `main`, or a manual run | Builds `apps/web` and deploys `apps/api` with Alchemy to `qulo.ahargunyllib.dev` |
| `release.yml` | every push to `main` | Keeps the version pull request up to date. Tags and releases when it merges. |

The "All In One" ruleset on `main` requires **Ready**, **Secret scan** and **PR title**, and allows squash merge only.

## Check a deploy

Open `https://qulo.ahargunyllib.dev/api/health` from your own browser or machine. It answers `200` with `{"database":"ok","venueObject":"ok"}`, or `503` with the check that failed.

The deploy workflow can't check this itself. Bot Fight Mode is on for the `ahargunyllib.dev` zone, and it answers `403` to scripted requests from GitHub's runners. The Free plan has no rule to exempt them.

## Roll back

Run the deploy workflow on an older commit:

```sh
gh workflow run deploy.yml -f sha=<commit>
```

A rollback redeploys the Worker code only. It never undoes a migration, so a migration must work with the code before it too.

## Append-only rules

These can't change once merged, because production data already depends on them:

- D1 migrations in `apps/api/migrations`.
- VenueObject migrations in `apps/api/venue-migrations`. They run inside each Venue's Durable Object when it starts.
- Event versions, such as `SessionStarted.v1`. A breaking change adds `.v2`. Each version's schema is a file in `apps/api/event-schemas`.

CI fails when a merged migration file or Event schema file is changed, renamed or deleted.

## Add an Event version

An **Event** is stored in each **Venue**'s log and sent to the queue as JSON, and **Handlers** read old **Events** for as long as the log keeps them. So the JSON of a merged version never changes.

`apps/api/tests/event-schemas.test.ts`, part of `vp run ready`, writes the JSON Schema of every member of `VenueEvent` and compares it with `apps/api/event-schemas/<type>.json`. It fails, naming the type, when:

- a merged version's schema changed: a field added, removed, renamed or retyped, or a limit such as a maximum length changed;
- a snapshotted version is no longer in `VenueEvent`;
- in CI, a version has no snapshot yet.

To add a new **Event**, or a new version of one:

1. Add the schema to `packages/domain/src/event.ts` with `makeEvent`, its type ending in `.v1`, or in the next number for a new version. Keep the old version as it is.
2. Add it to the `VenueEvent` union. Keep the old version in the union, so old logs still decode, and make every **Handler** accept both.
3. Run `vp test` once. It writes the new snapshot file. Commit it with the schema.
4. List the **Event** in the [Event catalog](../architecture.md#event-catalog-v1).

Change a version only before it merges. Then update its snapshot with `vp test -u` and commit both. Once merged, `vp test -u` would pass locally, but CI fails on the changed snapshot file.

The snapshot is JSON Schema, so it can't see a custom check written as a function, such as `Schema.makeFilter`. A change to one is still a breaking change: add a new version. An Effect upgrade that writes JSON Schema differently fails the check without a real change. Then regenerate the files with `vp test -u` and compare them by hand. If the JSON on the wire is the same, the owner merges the pull request past the append-only check, which the ruleset's admin bypass allows.

## Configuration

Production values live in the GitHub environment `production`, which only `main` can use.

| Name | Kind | What it is |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | secret | Lets Alchemy deploy the Worker, D1, the Durable Object class and the queues |
| `CLOUDFLARE_ACCOUNT_ID` | variable | The Cloudflare account to deploy to |
| `RESEND_API_KEY` | secret, optional | Sends **Magic link** emails through Resend from a verified `qulo.ahargunyllib.dev` domain. Without it, "send magic link" answers that email sign-in is unavailable. |
| `INVITE_TOKEN_KEY` | secret, optional | Seals each **Invite** link's token in `MemberInvited.v2`, so the `email` **Handler** can email the link. Any long random string, such as the output of `openssl rand -base64 32`. Without it, or without `RESEND_API_KEY`, no invite email goes out, and the inviter copies the link. Changing it leaves the **Invites** sealed under the old key without an email. |
| `GOOGLE_CLIENT_ID` | variable, optional | The Google Cloud OAuth client (type "Web application") for Google sign-in. Its authorized redirect URI is `https://qulo.ahargunyllib.dev/api/auth/google/callback`. |
| `GOOGLE_CLIENT_SECRET` | secret, optional | The same OAuth client's secret. It also signs the short-lived Google sign-in state cookie. Without both Google values, "Continue with Google" answers that Google sign-in is unavailable. |
| `TURNSTILE_SITE_KEY` | variable, optional | The public key of a Turnstile widget for `qulo.ahargunyllib.dev`, mode "Managed". The sign-in page renders the widget with it. |
| `TURNSTILE_SECRET_KEY` | secret, optional | The same widget's secret. "Send magic link" checks the widget's token with it. Without both Turnstile values, the check is off and the rate limits still apply. |
| `OPERATOR_USER_IDS` | variable, optional | The **User** ids of the **Operators**, separated by commas. Only they can open the hidden operator pages, such as the [dead letters](./dead-letters.md). Unset, nobody can. |

The Worker reads these when it deploys and has defaults, so they need no GitHub value: `APP_URL` (`https://qulo.ahargunyllib.dev`, the origin that **Magic links** and the Google redirect URI point to) and `MAIL_FROM` (`Qulo <sign-in@qulo.ahargunyllib.dev>`).

Adding a required name is a breaking change for the deploy: put `!` in the pull request title and set the value before merging.
