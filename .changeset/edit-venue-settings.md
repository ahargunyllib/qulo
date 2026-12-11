---
"api": minor
---

Edit Venue settings. Setup now asks every Venue setting with the suggested answer already chosen, and a Member with the `manage-settings` Permission can see and change them later at `/venues/:venueId/settings`. The VenueObject checks the Permission with `can()` against its own Members and Roles, then saves the settings and a `VenueSettingsChanged.v1` Event in one transaction. Setup records `VenueCreated.v2` with every setting, and a migration gives existing Venues the suggested answers. A Membership now lists the Member's Permissions, and an invalid request body answers 400 with one message per field.
