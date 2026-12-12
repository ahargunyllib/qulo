---
"api": patch
---

Cut a little CPU from a new isolate and a woken `VenueObject`. The log line's route table reads each endpoint's method and path instead of walking every schema with `HttpApi.reflect`. A woken `VenueObject` checks with one read that it has every migration in the bundle and skips the migration runner; a new one still runs them all. `docs/architecture.md` has the production CPU numbers after #74 and what is left over the 10 ms limit.
