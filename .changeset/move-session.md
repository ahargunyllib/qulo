---
"api": minor
---

Move a running Session to another Table. A Member with `move-sessions` presses Move on a Playing Table's card and picks one of the Free Tables, grouped by Table type. The move ends one Segment and starts the next at the same server instant, and the VenueObject writes `SessionMoved.v1`. Each Segment is priced by its own Table type's Rate rules version in force when it started, and the stopped Session shows one table time Line per Segment, named by its Table. A Package session follows the "move to another Table type" Venue setting: it keeps counting, it may move only within its Table type, or the Package ends at the first move to another Table type and later time is priced by the new Table type's Rate rules. Moving onto a playing, archived or unknown Table, onto the same Table, or onto a Table type with no Rate rules is refused, and two moves to one Table let only one through.
