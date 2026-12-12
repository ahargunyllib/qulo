---
"api": minor
---

Add the landing page, the Privacy Policy and the Terms. A signed-out visitor at `/` sees what Qulo does, a still picture of the Board built from the real Board cards, "Try the demo", "Sign in", and how Qulo is built, with links to the Privacy Policy, the Terms and GitHub. "Try the demo" opens the sign-in page until the Demo venue ships. A signed-in User at `/` sees their Venues, as before. Sign-in moves to `/sign-in`: Google sign-in errors now come back to `/sign-in?signInError=…`, a signed-out `/` with a `signInError` or a `notice` still shows the sign-in page, and a signed-in User who opens `/sign-in` goes on to its `returnTo` or home. `/privacy` and `/terms` show whether or not anyone is signed in, print without the links around them, and are written in Markdown that Vite compiles at build time. `index.html` gets a description, Open Graph and Twitter tags, and a theme color for light and dark mode.
