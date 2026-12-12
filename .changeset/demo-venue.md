---
"api": minor
---

Add `POST /api/demo`, which creates a Demo venue for a visitor with no sign-up. The abuse guard checks the per-address limit and Turnstile, and a daily cap allows 40 Demo venues in 24 hours. The Worker makes a temporary User, the new VenueObject sets the Venue up from seed data through the same Commands a Member uses, each at a time before now (Tables, day and night Rate rules, a Package, the Menu, Sessions playing, one near its Package's end, one moved to VIP, one awaiting payment, Orders and a Reserved Table), and the Worker writes 14 Business days of past sales into the report Read models. The visitor is signed in as the Owner until the Demo venue expires, 24 hours later, and that auth session is never extended. A new Event, `DemoVenueCreated.v1`, sets the demo flag and the expiry on the Venue's D1 row.
