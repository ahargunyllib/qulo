---
"api": minor
---

"Try the demo" on the landing page now starts a Demo venue and opens its Board. Turnstile runs in the background while the page is open. If the start fails, the page says why and offers to try again. Inside a demo, a banner on every page says when the demo is deleted, and the bar shows "Demo visitor" instead of the email. `GET /api/auth/me` now also answers `demoEndsAt`. The Privacy Policy says what starting the demo keeps.
