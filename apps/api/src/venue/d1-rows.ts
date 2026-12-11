import { D1Client } from "@effect/sql-d1";
import type { VenueCreated, VenueCreatedV1, VenueEvent } from "@qulo/domain";
import { ownerRoleId } from "@qulo/domain";
import { Context, DateTime, Effect, Layer, Match } from "effect";
import type { SqlError } from "effect/sql";

/**
 * Writes a Venue's D1 rows (`venues`, `roles`, `memberships`) from the Events
 * its VenueObject wrote (ADR 0007). Every write is safe to repeat.
 */
export class D1Rows extends Context.Service<
  D1Rows,
  {
    /** Writes the rows for these Events, in order, in one D1 batch. */
    readonly write: (
      events: readonly VenueEvent[]
    ) => Effect.Effect<void, SqlError.SqlError>;
  }
>()("api/venue/D1Rows") {}

/**
 * Whether an Event writes D1 rows. Only these are marked as behind, so a
 * Command whose Events have none never waits on D1.
 */
export const hasD1Rows = Match.type<VenueEvent>().pipe(
  Match.discriminatorsExhaustive("type")({
    "VenueCreated.v1": () => true,
    "VenueCreated.v2": () => true,
    // Settings live only in the VenueObject.
    "VenueSettingsChanged.v1": () => false,
  })
);

export const layer = Layer.effect(
  D1Rows,
  Effect.gen(function* () {
    const d1 = yield* D1Client.D1Client;

    // A Venue is created once, so its rows only ever insert. A repeat
    // changes nothing, and never undoes a later Event's change.
    const venueCreated = ({
      venueId,
      occurredAt,
      payload,
    }: VenueCreated | VenueCreatedV1) => [
      d1`INSERT INTO venues (id, name, owner_id, created_at)
         VALUES (${venueId}, ${payload.name}, ${payload.ownerId},
                 ${DateTime.formatIso(occurredAt)})
         ON CONFLICT (id) DO NOTHING`,
      ...payload.roles.map(
        (role) =>
          d1`INSERT INTO roles (venue_id, id, name, permissions)
             VALUES (${venueId}, ${role.id}, ${role.name},
                     ${JSON.stringify(role.permissions)})
             ON CONFLICT (venue_id, id) DO NOTHING`
      ),
      d1`INSERT INTO memberships (venue_id, user_id, role_id)
         VALUES (${venueId}, ${payload.ownerId}, ${ownerRoleId})
         ON CONFLICT (venue_id, user_id) DO NOTHING`,
    ];

    const statementsFor = Match.type<VenueEvent>().pipe(
      Match.discriminatorsExhaustive("type")({
        "VenueCreated.v1": venueCreated,
        "VenueCreated.v2": venueCreated,
        "VenueSettingsChanged.v1": () => [],
      })
    );

    return D1Rows.of({
      write: Effect.fn("D1Rows.write")(function* (events) {
        const statements = events.flatMap(statementsFor);

        if (statements.length > 0) {
          yield* d1.batch(statements);
        }
      }),
    });
  })
);
