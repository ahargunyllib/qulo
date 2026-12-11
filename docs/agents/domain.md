# Domain docs

How the engineering skills read this repo's domain docs before they explore the code. This repo has one context.

## Before exploring, read these

- **[`GLOSSARY.md`](../../GLOSSARY.md)** at the repo root.
- **[`docs/adr/`](../adr/)**: read the ADRs that touch the area you are about to work in.
- **[`docs/product.md`](../product.md)** for scope and **[`docs/architecture.md`](../architecture.md)** for how the parts talk.

If a file is missing, carry on and don't flag it. The `/domain-modeling` skill creates glossary entries and ADRs when a term or decision is actually settled.

## File structure

```
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-effect-alchemy-cloudflare-free.md
│   ├── 0002-one-durable-object-per-venue.md
│   └── ...
├── apps/
└── packages/
```

## Use the glossary's vocabulary

When your output names a domain concept, such as in an issue title, a refactor proposal, a hypothesis or a test name, use the term as `GLOSSARY.md` defines it. Don't drift to synonyms the glossary avoids.

If the concept you need isn't in the glossary yet, either you are inventing language the project doesn't use (reconsider), or there is a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, say so plainly instead of overriding it silently:

> _Contradicts ADR 0002 (one Durable Object per Venue), but worth reopening because…_

An ADR records only a decision the owner made. An ADR drafted for an open decision carries `**Status:** proposed` until the owner accepts it.
