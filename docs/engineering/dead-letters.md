# Dead letters

What to do when a queue message fails every try. Words in bold are defined in the [glossary](../../GLOSSARY.md). Why the page is hidden is in [ADR 0011](../adr/0011-operator-pages-are-a-platform-check.md).

## How a message dies

1. The consumer passes each **Event** in a message to every **Handler** that wants it. If a **Handler** fails, the message is tried again after 30 seconds, then twice as long each time. D1's `failed_messages` keeps the tries and the last error.
2. After 5 tries, the queue moves the message to `qulo-events-dlq`.
3. The dead-letter queue's consumer stores it in `failed_messages` and marks it dead. If D1 is down, it tries again every hour, 5 times. A dead-letter queue keeps a message for 24 hours on the Free plan, so a D1 outage longer than about 5 hours loses it. The **Events** stay in each **Venue**'s log.

Only a dead message shows on the page. A message that works on a later try is forgotten.

## Become an Operator

1. Sign in to Qulo, then open `/api/auth/me`. Copy `user.id`.
2. In GitHub, open the repository's **Settings → Environments → production → Variables**. Set `OPERATOR_USER_IDS` to the ids, separated by commas.
3. Deploy: run the deploy workflow, or merge to `main`. The Worker reads the list when it deploys.

Locally, set `OPERATOR_USER_IDS` in the shell before `alchemy dev`.

## Replay a dead letter

1. Open `https://qulo.ahargunyllib.dev/operator/dead-letters`. It lists the 50 newest dead letters, each with its **Venue**, its **Event** types and ids, its tries, when it first and last failed, and the last error.
2. Read the error, then fix the cause first: deploy a fix to the **Handler**, or wait for the outage to end. A replay before the fix fails 5 more times and comes back.
3. Press **Replay**. The message goes to `qulo-events` again, and the row shows "Replayed" with when and by whom.

A replay is safe to repeat. Each **Handler** writes its `handled_events` row in the same D1 batch as its own writes, so it skips every **Event** it already handled, and handles only the rest. A message that fails every try again shows as "Not replayed" again.

If the page says the queue didn't take the message, nothing changed: press **Replay** again.

## Look closer

The page doesn't show the body. To read it, query D1:

```sh
wrangler d1 execute <database> --remote \
  --command "SELECT body FROM failed_messages WHERE id = '<id>'"
```

The id is the SHA-256 of the body, so the same message has the same id on every try, and in the dead-letter queue.
