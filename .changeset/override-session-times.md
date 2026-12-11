---
"api": minor
---

Fix a Session's times with an Override. A Member with `override-session-times` presses "Fix times" on a Playing Table's card or an Awaiting payment row and changes the start, a move or the stop, with a required reason. The recorded times never change: each Override is its own row and `SessionTimesOverridden.v1` Event, with the old and new times, the reason and the actor, and the Board, the estimate, the Package's Time's up and the price use the effective times. A stopped, unpaid Session is priced again. Times out of order, in the future, under a minute or more than 24 hours from the recorded ones are refused with a plain message. Every Member sees "Times fixed" and the history: the recorded time, the new one, who and why.
