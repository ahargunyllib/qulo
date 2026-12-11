---
"api": minor
---

Set up Rate rules and Special dates. A Member with the `manage-rates` Permission opens `/venues/:venueId/rates` from the Venue page and edits each Table type's week as a list of Time windows (days, start, end and hourly rate), and its Special dates by date, with add, edit and remove. Saving is refused while any minute of the week or of a Special date has no rate or more than one, and the refusal names the times in plain words, such as "No rate every day from 06:00 to 10:00." Setup gives each Table type a suggested rate of Rp30,000 an hour for the whole week, and adding a Table type on the Tables page asks for its rate too. Each save adds a version of the Table type's Rate rules and keeps the older ones, so a change never reprices a stopped Session. The VenueObject writes `RateRulesChanged.v1`, `SpecialDateSaved.v1` and `SpecialDateRemoved.v1`. Rate rules have no D1 copy.
