---
"api": minor
---

Show the Bill of a Session or a Counter sale. "Bill" on a Playing Table's card, an "Awaiting payment" row or an open Counter sale, and "See the Bill" after a stop, open it for any Member who may see the Board. A stopped Session's table time is the one priced at the stop, or at an Override of its times, with the pricing settings stored then and each Segment's Rate rules version: `computeBill` takes them as `tableTimeSettings`. Its Orders, service charge, tax and total rounding follow the Venue settings in force until it is paid. A Playing Table's Bill is an estimate up to now, read again every minute while open, and its card shows "Bill so far". The Lines follow P8 to P11 and P13, with amounts in one column on a tablet and a phone. `GET /api/venues/:venueId/sessions/:sessionId/bill` and `GET /api/venues/:venueId/counter-sales/:billId/bill` read it, with no Event and no migration.
