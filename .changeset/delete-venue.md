---
"api": minor
---

Delete a Venue. The Owner types the Venue's name on a new page linked from the bottom of Venue settings, and the VenueObject checks `can()` and the name again. It writes `VenueDeleted.v1` and marks the Venue deleted in one transaction, so every later Command and read answers 404. Then it deletes the Venue's D1 rows (venues, memberships, roles, invites) and erases its own storage. If D1 is down, the alarm finishes both. D1 writes from a VenueObject now go one at a time, so a late write can't bring a deleted row back.
