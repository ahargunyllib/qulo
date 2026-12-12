# Operator pages are a platform check, outside `can()`

Cloudflare never drains a dead-letter queue, so a queue message that failed every try waits for a person. The owner decided on 12 December 2026 that a hidden operator page lists those messages, each with a Replay button.

The page belongs to whoever runs Qulo itself, not to a **Venue**. A dead letter can carry any **Venue**'s **Events**, and replaying it touches every **Handler**. So who may open it is a platform check, not a **Venue** **Permission**:

- An **Operator** is a signed-in **User** whose id is in the `OPERATOR_USER_IDS` environment variable, separated by commas. Unset or empty means nobody.
- The Worker checks it in its own middleware, `RequireOperator`, before any operator endpoint runs. It never goes through `can()`, and no **Role** or **Permission** grants it.
- Everyone else gets 404, signed out included, with the same body. The web app shows the home page, as for a path that doesn't exist. Nothing tells a visitor the page is there.
- The list is read when the Worker deploys, like the other settings in [Releases](../engineering/releases.md#configuration). Adding or removing an **Operator** is a deploy.

**Revisit when:** Qulo has more than one or two **Operators**, or an operator page needs finer rights than all or nothing.

## Considered Options

- **A Permission, checked with `can()`.** **Permissions** belong to a **Venue**'s **Roles** ([ADR 0006](./0006-custom-roles-with-a-built-in-owner.md)), and every **Venue** makes its own. An **Owner** holds every **Permission**, so any **Owner** would see every **Venue**'s failed messages. A platform right doesn't fit that model.
- **An `operator` flag on `users` in D1.** It needs a way to set the flag, and a D1 write is easier to make by mistake than a deploy. With one **Operator**, an environment variable is simpler.
- **Cloudflare Access in front of the page.** It protects a path, not an API call made by the web app with the auth session cookie, and it is one more thing to set up and keep in step.
- **403 for a signed-in User who isn't an Operator.** It would say the page exists. 404 hides it.

## Consequences

- `OPERATOR_USER_IDS` is a GitHub variable in the `production` environment, passed to the deploy. It holds **User** ids, which aren't secret.
- An **Operator** who deletes their account stops being one: their id no longer signs anyone in.
- Every operator endpoint sits behind `RequireOperator`. A new operator page adds its endpoints to the same group.
- The runbook is [Dead letters](../engineering/dead-letters.md).
