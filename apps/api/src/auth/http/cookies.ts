import { authSessionCookie } from "@qulo/api";
import type { AuthSession } from "@qulo/domain";
import { DateTime, Effect, Redacted } from "effect";
import type { Cookies } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";

type CookieOptions = NonNullable<Cookies.Cookie["options"]>;

const base = {
  httpOnly: true,
  secure: true,
  sameSite: "lax",
  path: "/",
} as const satisfies CookieOptions;

/** Puts the auth session's token in the browser until the auth session expires. */
export const setAuthSessionCookie = (input: {
  readonly token: Redacted.Redacted;
  readonly authSession: AuthSession;
}) =>
  Effect.gen(function* () {
    const maxAge = DateTime.distance(
      yield* DateTime.now,
      input.authSession.expiresAt
    );

    yield* HttpApiBuilder.securitySetCookie(
      authSessionCookie,
      Redacted.value(input.token),
      { ...base, maxAge }
    );
  });

export const clearAuthSessionCookie = HttpApiBuilder.securitySetCookie(
  authSessionCookie,
  "",
  { ...base, maxAge: 0 }
);
