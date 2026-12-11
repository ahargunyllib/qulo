import { AlreadyOwnsAVenue, Api, CurrentUser, VenueNotFound } from "@qulo/api";
import type { Venue } from "@qulo/domain";
import {
  can,
  CorrelationId,
  Membership,
  ownerRoleId,
  ownerRoleName,
  VenueId,
} from "@qulo/domain";
import { Context, Effect, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { CreateVenue } from "./commands.ts";
import * as Memberships from "./memberships.ts";

/**
 * Sends Commands to a Venue's VenueObject. The Worker forwards every Venue
 * write here and never writes Venue state itself (ADR 0002).
 */
export class VenueCommands extends Context.Service<
  VenueCommands,
  { readonly createVenue: (command: CreateVenue) => Effect.Effect<Venue> }
>()("api/venue/VenueCommands") {}

const handlers = HttpApiBuilder.group(
  Api,
  "venues",
  Effect.fnUntraced(function* (group) {
    const commands = yield* VenueCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    return group.handleAll({
      create: Effect.fn("api.venues.create")(function* ({ payload }) {
        const { user } = yield* CurrentUser;
        const ownsAVenue = yield* memberships.ownsAVenue(user.id);

        const decision = can(
          { role: "user" },
          { _tag: "CreateVenue", ownsAVenue },
          { demo: false }
        );

        if (!decision.allowed) {
          return yield* new AlreadyOwnsAVenue();
        }

        const venueId = VenueId.make(yield* random.uuidV7());
        const correlationId = CorrelationId.make(yield* random.uuidV4());

        yield* Effect.annotateLogsScoped({
          venue_id: venueId,
          correlation_id: correlationId,
        });

        const venue = yield* commands.createVenue(
          new CreateVenue({
            venueId,
            actorId: user.id,
            correlationId,
            ownsAVenue,
            name: payload.name,
            settings: payload.settings,
          })
        );

        return new Membership({
          venue,
          role: { id: ownerRoleId, name: ownerRoleName },
        });
      }),
      list: Effect.fn("api.venues.list")(function* () {
        const { user } = yield* CurrentUser;

        return yield* memberships.list(user.id);
      }),
      get: Effect.fn("api.venues.get")(function* ({ params }) {
        const { user } = yield* CurrentUser;

        const found = yield* memberships.find({
          userId: user.id,
          venueId: params.venueId,
        });

        return yield* Option.match(found, {
          onNone: () => new VenueNotFound(),
          onSome: Effect.succeed,
        });
      }),
    });
  })
);

/** The `venues` endpoints. Needs VenueCommands, a SQL client on D1 and SecureRandom. */
export const layer = handlers.pipe(Layer.provide(Memberships.layer));
