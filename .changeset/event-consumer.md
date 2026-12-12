---
"api": minor
---

Handle queued Events and replay dead letters. The queue consumer passes each Event to every Handler that wants it, from a registry that ships with no Handlers yet. Each Handler's writes for a message commit in one D1 batch with their `handled_events` rows, so an Event seen twice is skipped, and a failing Handler retries the message without redoing what the others committed. A failed try is recorded in D1's `failed_messages` and retried after 30 seconds, then twice as long; after 5 tries the dead-letter queue's consumer stores the message there. A hidden operator page at `/operator/dead-letters` lists dead letters and replays one to `qulo-events`. Only a User whose id is in `OPERATOR_USER_IDS` may open it; everyone else gets 404 (ADR 0011). Migration `0009_handled_events.sql` adds `handled_events` and `failed_messages`.
