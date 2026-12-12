import type { Email } from "@qulo/domain";
import { UserId, VenueId } from "@qulo/domain";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

/**
 * What the Worker reads from D1 around Invites. The VenueObject decides
 * whether an Invite still works: D1 only says which Venue to ask.
 */
export class InviteDirectory extends Context.Service<
  InviteDirectory,
  {
    /** The Venue of the Invite whose link has this token hash, pending or not. */
    readonly venueOfToken: (
      tokenHash: string
    ) => Effect.Effect<Option.Option<VenueId>>;
    /** The User who signs in with this email, if there is one. */
    readonly userForEmail: (
      email: Email
    ) => Effect.Effect<Option.Option<UserId>>;
    /**
     * How many invite emails the `email` Handler started to send since
     * `since`, for every Venue together.
     */
    readonly countEmailedSince: (since: DateTime.Utc) => Effect.Effect<number>;
  }
>()("api/venue/InviteDirectory") {}

export const layer = Layer.effect(
  InviteDirectory,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const venueOfToken = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ venueId: VenueId }),
      execute: (tokenHash) =>
        sql`SELECT venue_id FROM invites WHERE token_hash = ${tokenHash}`,
    });

    const userForEmail = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ id: UserId }),
      execute: (email) => sql`SELECT id FROM users WHERE email = ${email}`,
    });

    const countEmailedSince = SqlSchema.findOne({
      Request: Schema.String,
      Result: Schema.Struct({ sent: Schema.Number }),
      execute: (since) =>
        sql`SELECT COUNT(*) AS sent FROM invite_emails WHERE claimed_at >= ${since}`,
    });

    return InviteDirectory.of({
      venueOfToken: (tokenHash) =>
        venueOfToken(tokenHash).pipe(
          Effect.map(Option.map((row) => row.venueId)),
          Effect.orDie
        ),
      userForEmail: (email) =>
        userForEmail(email).pipe(
          Effect.map(Option.map((row) => row.id)),
          Effect.orDie
        ),
      countEmailedSince: (since) =>
        countEmailedSince(DateTime.formatIso(since)).pipe(
          Effect.map((row) => row.sent),
          Effect.orDie
        ),
    });
  })
);
