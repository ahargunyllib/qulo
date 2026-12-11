# Every business rule is a Venue setting, chosen during setup

Billiard halls price and run their nights differently. So when a rule could reasonably differ between halls, Qulo doesn't pick one answer. It makes the rule a **Venue setting**. Examples: whether the **Minimum charge** applies to **Package sessions**, what happens to a **Package** when its **Session** moves to another **Table type**, whether prices include tax, and how the total is rounded.

When a **User** creates a **Venue**, setup asks about each **Venue setting**. Every question explains the rule in plain words, shows an example, and has the usual answer already selected. Every answer can be changed later in settings. A **Demo venue** skips setup and uses its seed answers.

Pricing in `packages/domain` takes the **Venue settings** as input, and its table of tests covers every answer of every setting.

These rules are not **Venue settings**, because they protect money, security or the audit trail:

- Money is whole rupiah.
- Every timestamp is stored in UTC and comes from the server clock. Local time, from the **Venue**'s time zone, is used only to split **Time windows**, find the **Business day**, and show times.
- A paid **Bill** changes only through a **Correction** ([ADR 0009](./0009-overrides-and-corrections.md)).
- Qulo never stops a **Session** by itself.
- **Magic links** and **Invites** expire on a fixed schedule.

**Revisit when:** setup takes a new **Venue** longer than a few minutes, or a setting is never changed from its suggested answer.

## Considered Options

- **Fixed rules, chosen by us.** Simpler code and fewer tests, but a hall whose rule differs can't use Qulo.
- **Settings with silent defaults and no setup.** It's faster to start, but an owner may never learn the rule exists until a **Bill** comes out wrong.

## Consequences

- Each new rule needs a setting, a setup question with a suggested answer, and test rows for every answer.
- Changing a **Venue setting** prices **Bills** from then on. It never reprices a paid **Bill**.
- A **Venue setting** change is a **Command** and writes an **Event**, like any other change to a **Venue**.
