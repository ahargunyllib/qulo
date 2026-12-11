---
"api": minor
---

The Board is live. Every tablet on it shows the same Board within a second: the VenueObject pushes the whole Board over a hibernatable WebSocket after every Command that changes it, and sends it whole again when a tablet reconnects. Only signed-in Members of the Venue connect. A removed Member's socket closes, and deleting the Venue closes every socket. The Board is cached in the VenueObject's memory and built from SQLite only after a Command changes it, so tablets no longer poll. The tablet prices running estimates itself between pushes, and shows "Reconnecting…" while its connection is down.
