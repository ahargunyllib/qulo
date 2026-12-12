---
"api": minor
---

Cron now deletes expired Demo venues. Every 15 minutes it finds up to 5 Demo venues in D1 whose expiry passed, and each VenueObject deletes itself through the Delete Venue path in its Owner's name, but only if its own row says it is an expired demo. Then cron deletes the expired visitors who are no longer in a standing Venue, which signs them out.
