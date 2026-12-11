---
"api": minor
---

Set up Packages. A Member with the `manage-rates` Permission opens `/venues/:venueId/packages` from the Venue page, sees the Packages grouped by Table type, and adds, edits and archives them. A Package has a name, one Table type, a play time from 1 minute to 24 hours, a price in whole rupiah, and an hourly rate for time played past it, which defaults to the Package's price per hour. Names are unique among the active Packages of a Table type, without case. Archiving keeps the row and hides the Package for new Sessions. A Package session will copy the Package's terms when it starts, so editing or archiving never changes a Session that already started. `can()` checks every Command in the Worker and again in the VenueObject, which writes `PackageSaved.v1` and `PackageArchived.v1`. Packages have no D1 copy.
