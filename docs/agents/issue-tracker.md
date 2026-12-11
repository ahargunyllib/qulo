# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues on `ahargunyllib/qulo`. Use the `gh` CLI for all operations. Do not use local Markdown files as the issue tracker.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies. Name things with the terms in `GLOSSARY.md`.
- **Read an issue**: `gh issue view <number> --comments`.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'`, with `--label` and `--state` filters as needed.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply or remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`. The labels are in [triage-labels.md](./triage-labels.md).
- **Close**: `gh issue close <number> --comment "..."`
- **Link a pull request**: put `Closes #<number>` in the pull request description.

GitHub shares one number space across issues and pull requests, so a bare `#42` may be either: try `gh pr view 42`, then `gh issue view 42`.

## Pull requests as a triage surface

**PRs as a request surface: no.**

## Milestones

Each roadmap milestone in [docs/roadmap.md](../roadmap.md) (M0 to M5) is a GitHub milestone with the same name. An issue for roadmap work belongs to one milestone.
