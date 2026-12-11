# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues on `ahargunyllib/qulo`. Use the `gh` CLI for all operations. Do not use local Markdown files as the issue tracker.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies. Name things with the terms in `GLOSSARY.md`.
- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'`, with `--label` and `--state` filters as needed.
- **Make an issue a sub-issue of a parent**: `gh issue create --parent <parent> ...`, or `gh issue edit <parent> --add-sub-issue <child>` afterwards.
- **Blocking**: use GitHub's native issue dependencies. Add an edge with `gh issue create --blocked-by <n>,<n> ...` or `gh issue edit <child> --add-blocked-by <blocker>`. A ticket is unblocked when every blocker is closed.
- **Count open blockers**: `gh api repos/ahargunyllib/qulo/issues/<n> --jq .issue_dependencies_summary.blocked_by`. Zero means the ticket can start.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply or remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`. The triage labels are in [triage-labels.md](./triage-labels.md).
- **Close**: post the explanation with `gh issue comment <number> --body "..."`, then run `gh issue close <number>`. On an issue that is already closed, `gh issue close --comment` drops the comment and still exits 0.
- **Link a pull request**: put `Closes #<number>` in the pull request description.

File issues only into `ahargunyllib/qulo`.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external pull requests as feature requests. `/triage` reads this flag.)_

When set to `yes`, pull requests use the same labels and states as issues, with the `gh pr` commands:

- **Read a pull request**: `gh pr view <number>`, then `gh pr view <number> --comments`, and `gh pr diff <number>` for the diff.
- **List external pull requests for triage**: `gh api --paginate 'repos/ahargunyllib/qulo/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`.
- **Comment, label or close**: `gh pr comment`, `gh pr edit --add-label` / `--remove-label`, `gh pr close`.

GitHub shares one number space across issues and pull requests, so a bare `#42` may be either: try `gh pr view 42`, then `gh issue view 42`.

## Milestones

Each roadmap milestone in [docs/roadmap.md](../roadmap.md) (M0 to M5) is a GitHub milestone with the same name. An issue for roadmap work belongs to one milestone: `gh issue create --milestone "<name>" ...`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is one issue, and each ticket is a **child** issue.

- **Map**: one issue labelled `wayfinder:map` that holds the Notes, Decisions so far and Fog sections. `gh issue create --label wayfinder:map`.
- **Child ticket**: a sub-issue of the map (see **Make an issue a sub-issue of a parent**), labelled `wayfinder:<type>`, where the type is `research`, `prototype`, `grilling` or `task`. Once claimed, the ticket is assigned to the person driving it.
- **Blocking**: see **Blocking** under Conventions.
- **Frontier query**: list the map's open sub-issues with no assignee and no open blocker, in map order. The first one wins. `gh api --paginate repos/ahargunyllib/qulo/issues/<map>/sub_issues --jq '.[] | select(.state == "open" and (.assignees | length) == 0 and .issue_dependencies_summary.blocked_by == 0) | "#\(.number) \(.title)"'`.
- **Claim**: `gh issue edit <n> --add-assignee @me`. This is the session's first write.
- **Resolve**: `gh issue comment <n> --body "<answer>"`, then `gh issue close <n>`, then add a pointer (a one-line gist and the link) to the map's Decisions so far.
