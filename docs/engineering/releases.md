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
| `ci.yml` | every pull request, every push to `main` | **Ready:** `vp run ready` (format, lint, types, unused code, tests) and the append-only migration check. **Secret scan:** TruffleHog over the full history. |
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
- Event versions, such as `SessionStarted.v1`. A breaking change adds `.v2`.

CI fails when a merged migration file is changed, renamed or deleted.

## Configuration

Production values live in the GitHub environment `production`, which only `main` can use.

| Name | Kind | What it is |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | secret | Lets Alchemy deploy the Worker, D1, the Durable Object class and the queues |
| `CLOUDFLARE_ACCOUNT_ID` | variable | The Cloudflare account to deploy to |
| `RESEND_API_KEY` | secret, optional | Sends **Magic link** emails through Resend from a verified `qulo.ahargunyllib.dev` domain. Without it, "send magic link" answers that email sign-in is unavailable. |
| `GOOGLE_CLIENT_ID` | variable, optional | The Google Cloud OAuth client (type "Web application") for Google sign-in. Its authorized redirect URI is `https://qulo.ahargunyllib.dev/api/auth/google/callback`. |
| `GOOGLE_CLIENT_SECRET` | secret, optional | The same OAuth client's secret. It also signs the short-lived Google sign-in state cookie. Without both Google values, "Continue with Google" answers that Google sign-in is unavailable. |
| `TURNSTILE_SITE_KEY` | variable, optional | The public key of a Turnstile widget for `qulo.ahargunyllib.dev`, mode "Managed". The sign-in page renders the widget with it. |
| `TURNSTILE_SECRET_KEY` | secret, optional | The same widget's secret. "Send magic link" checks the widget's token with it. Without both Turnstile values, the check is off and the rate limits still apply. |

The Worker reads these when it deploys and has defaults, so they need no GitHub value: `APP_URL` (`https://qulo.ahargunyllib.dev`, the origin that **Magic links** and the Google redirect URI point to) and `MAIL_FROM` (`Qulo <sign-in@qulo.ahargunyllib.dev>`).

Adding a required name is a breaking change for the deploy: put `!` in the pull request title and set the value before merging.
