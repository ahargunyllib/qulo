---
"api": minor
---

Write one wide event log line per unit of work: each HTTP request, `VenueObject` Command, Board WebSocket connect, alarm, queue message and cron run. The line carries the route template, status, outcome (`ok`, `refused` or `error`), the refusal tag, the User, the Venue, the correlation ID, the Events written and the duration, and folds every inner log into `logs` and `errors`. The HTTP line and the Command line it causes share one correlation ID. Path parameters are logged only as the route template, so a Receipt token never reaches a log, and any email address in a message is masked as `[email]`. Fields are added with `WideEvent.annotate`.
