---
"api": minor
---

Reserve a Table. A Member with `reserve-tables` marks a Table as Reserved from its card on the Board, with an optional note of up to 40 characters such as "Budi, 20:00", changes the note, and clears it. A Free or a Playing Table can be Reserved, and the Board shows the flag and the note on both. Starting a Session on a Reserved Table clears it in the same transaction. The VenueObject writes `TableReserved.v1` and `TableReservationCleared.v1`. An archived Table can't be Reserved.
