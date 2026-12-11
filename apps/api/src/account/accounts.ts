import { D1Client } from "@effect/sql-d1";
import type { Email, UserId } from "@qulo/domain";
import { Context, DateTime, Effect, Layer } from "effect";

/**
 * A User's own rows in D1: `users`, `auth_sessions` and `magic_links`. The
 * Venues they belong to change only through their VenueObjects.
 */
export class Accounts extends Context.Service<
  Accounts,
  {
    /**
     * Erases the account in one D1 batch, so it all happens or none of it
     * does: every auth session ends, their Magic links stop working and lose
     * the email, and the User row keeps only its id. Safe to repeat.
     */
    readonly erase: (user: {
      readonly id: UserId;
      readonly email: Email;
    }) => Effect.Effect<void>;
  }
>()("api/account/Accounts") {}

export const layer = Layer.effect(
  Accounts,
  Effect.gen(function* () {
    const d1 = yield* D1Client.D1Client;

    return Accounts.of({
      erase: Effect.fn("Accounts.erase")(function* (user) {
        const now = DateTime.formatIso(yield* DateTime.now);

        yield* d1
          .batch([
            d1`DELETE FROM auth_sessions WHERE user_id = ${user.id}`,
            // The rows stay, without the email, so today's count of sign-in
            // emails still holds them. A link not used yet stops working.
            d1`UPDATE magic_links
               SET email = '', used_at = COALESCE(used_at, ${now})
               WHERE email = ${user.email}`,
            // Removed membership rows still point at the User, and keep a
            // late older Event from bringing them back (ADR 0007). So the row
            // stays, with an id and nothing personal. `deleted:<id>` is not an
            // email, so the email can sign up again as a new User.
            d1`UPDATE users
               SET email = 'deleted:' || id, name = NULL,
                   google_subject = NULL, deleted_at = ${now}
               WHERE id = ${user.id} AND deleted_at IS NULL`,
          ])
          .pipe(Effect.orDie);
      }),
    });
  })
);
