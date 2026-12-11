---
"api": patch
---

Check that every Command writes its Events to the outbox. A test runs every VenueObject method and fails when one changes state without an Event, or writes an Event without changing state, and every stored Event decodes from its row. A Special date with an impossible month or day, such as `2026-13-01`, is now refused as not a real date instead of failing the request.
