# Sign in with Google or a magic link, written in Effect, with email through Resend

Users sign in with Google or with a magic link sent by email. There are no passwords, so there's nothing to reset, leak or store. Both flows are written in Effect, the same way `padukan` writes Google sign-in. Auth sessions are random tokens in an `HttpOnly` cookie, stored as hashes in D1. Magic links are single use, expire after 15 minutes, and are stored only as hashes.

Email goes through Resend's free tier: 3,000 emails a month and 100 a day, sent from a verified `qulo.ahargunyllib.dev` domain. It sits behind a `Mailer` service, so the provider can change without touching sign-in. Turnstile and rate limits protect the "send magic link" endpoint, so one script can't use up the daily email budget.

**Revisit when:** Cloudflare Email Service can send to any address on the Free plan, or we go over Resend's daily limit.

## Considered Options

- **Email and password.** Rejected: it means password storage, resets and breach risk, for no gain over magic links.
- **Better Auth or another auth library.** It saves some code, but it doesn't fit D1 and Effect cleanly, and writing the flow ourselves shows we understand it.
- **Cloudflare Email Service.** On the Free plan it only sends to verified addresses. Sending to anyone needs Workers Paid.

## Consequences

- People without a Google account can still join through a magic link, which matters for cashiers.
- Sign-in depends on Resend being up. Google sign-in still works if it isn't.
- We own the security of the flow: PKCE and signed `state` for Google, hashed tokens, short expiry and single use for links.
