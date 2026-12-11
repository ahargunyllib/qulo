---
"api": minor
---

Create a Venue. A signed-in User answers three setup questions, becomes the Venue's Owner, and gets the starter Roles Admin and Cashier. The Venue's VenueObject records a `VenueCreated.v1` Event and copies the Venue, its Roles and the Owner's membership to D1, retrying with an alarm when D1 is down.
