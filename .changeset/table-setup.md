---
"api": minor
---

Set up Table types and Tables. Setup on Create Venue gains a step with a suggested start, one Table type "Regular" with Tables 1 to 4, which the Venue can change. A Member with the `manage-tables` Permission opens `/venues/:venueId/tables` from the Venue page, sees the Tables grouped by Table type in the Board's order, and adds, renames, reorders, moves to another Table type and archives them. Archiving keeps the row, so past Sessions still name it, and hides it from the list. A Table type that active Tables use can't be archived, and names them. A Table with a running Session can't be archived or moved to another Table type, enforced once Sessions exist. Names are unique among active ones, without case. `can()` checks every Command in the Worker and again in the VenueObject, which writes `TableTypeSaved.v1`, `TableTypeArchived.v1`, `TableSaved.v1`, `TableArchived.v1` and `TablesReordered.v1`. Tables have no D1 copy.
