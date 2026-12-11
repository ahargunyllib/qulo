import {
  AlreadyOwnsAVenue,
  Api,
  CurrentUser,
  NotAllowed,
  VenueNotFound,
} from "@qulo/api";
import type { UserId, Venue, VenueSettings } from "@qulo/domain";
import { can, CorrelationId, VenueId } from "@qulo/domain";
import { Context, Effect, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import type { CommandRefused } from "./commands.ts";
import { ChangeSettings, CreateVenue, ReadSettings } from "./commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import * as Memberships from "./memberships.ts";

/**
 * Sends Commands to a Venue's VenueObject. The Worker forwards every Venue
 * write here and never writes Venue state itself (ADR 0002).
 */
export class VenueCommands extends Context.Service<
  VenueCommands,
  {
    readonly createVenue: (command: CreateVenue) => Effect.Effect<Venue>;
    readonly getSettings: (
      request: ReadSettings
    ) => Effect.Effect<VenueSettings, CommandRefused>;
    readonly changeSettings: (
      command: ChangeSettings
    ) => Effect.Effect<VenueSettings, CommandRefused>;
  }
>()("api/venue/VenueCommands") {}

/** The VenueObject's refusal, as the API answers it: 403 with the reason. */
const notAllowed = (refused: CommandRefused) =>
  Effect.fail(
    new NotAllowed({ reason: refused.reason, permission: refused.permission })
  );

const handlers = HttpApiBuilder.group(
  Api,
  "venues",
  Effect.fnUntraced(function* (group) {
    const commands = yield* VenueCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * The Venue, if the User is its Member in D1. A non-Member gets the same
     * 404 as a Venue that doesn't exist. The VenueObject checks the Member's
     * Permission again from its own tables.
     */
    const memberVenue = Effect.fn("api.venues.memberVenue")(function* (input: {
      readonly userId: UserId;
      readonly venueId: VenueId;
    }) {
      const found = yield* memberships.find(input);

      yield* Effect.annotateLogsScoped({ venue_id: input.venueId });

      return yield* Option.match(found, {
        onNone: () => new VenueNotFound(),
        onSome: (membership) => Effect.succeed(membership.venue),
      });
    });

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

        return Memberships.ownerMembership(venue);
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
      getSettings: Effect.fn("api.venues.getSettings")(function* ({ params }) {
        const { user } = yield* CurrentUser;

        const venue = yield* memberVenue({
          userId: user.id,
          venueId: params.venueId,
        });

        return yield* commands
          .getSettings(
            new ReadSettings({ venueId: venue.id, actorId: user.id })
          )
          .pipe(Effect.catchTag("CommandRefused", notAllowed));
      }, Effect.scoped),
      changeSettings: Effect.fn("api.venues.changeSettings")(function* ({
        params,
        payload,
      }) {
        const { user } = yield* CurrentUser;

        const venue = yield* memberVenue({
          userId: user.id,
          venueId: params.venueId,
        });

        const correlationId = CorrelationId.make(yield* random.uuidV4());

        yield* Effect.annotateLogsScoped({ correlation_id: correlationId });

        return yield* commands
          .changeSettings(
            new ChangeSettings({
              venueId: venue.id,
              actorId: user.id,
              correlationId,
              settings: payload,
            })
          )
          .pipe(Effect.catchTag("CommandRefused", notAllowed));
      }, Effect.scoped),
    });
  })
);

/** The `venues` endpoints. Needs VenueCommands, a SQL client on D1 and SecureRandom. */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
