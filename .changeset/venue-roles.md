---
"api": minor
---

Make, edit and delete Roles. A Member with the `manage-roles` Permission sees every Role at `/venues/:venueId/roles`, the Owner first, with its Permissions in plain words and how many Members and pending Invites hold it. They can make a Role, edit its name and Permissions, and delete a Role nobody holds. `can()` checks every save and delete in the Worker and again in the VenueObject: the Owner Role is fixed, nobody gives a Permission their own Role doesn't hold, nobody edits the Role they hold, and a Role that Members or pending Invites hold can't be deleted. Role names are unique in a Venue, without case. Saving writes `RoleSaved.v1`, deleting writes `RoleDeleted.v1`, and the VenueObject copies the change to D1's `roles`, where a newer save always wins. A Member gets their Role's new Permissions on their next request.
