import type { ReservedTable } from "@qulo/api";
import { Api, CurrentUser, TableNotFound, VenueNotFound } from "@qulo/api";
import type { TableId, VenueId } from "@qulo/domain";
import {
  actorOfMembership,
  can,
  CorrelationId,
  reserveTable,
} from "@qulo/domain";
import { Context, Effect, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as WideEvent from "../wide-event.ts";
import type { CommandRefused, VenueGone } from "./commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "./http.ts";
import * as Memberships from "./memberships.ts";
import type { ReservationRejected } from "./reservation-commands.ts";
import { ClearReservation, ReserveTable } from "./reservation-commands.ts";

type Refusal = CommandRefused | VenueGone | ReservationRejected;

/**
 * Sends Reserved flag Commands to a Venue's VenueObject. The Worker never
 * writes a Table itself (ADR 0002).
 */
export class ReservationCommands extends Context.Service<
  ReservationCommands,
  {
    readonly reserveTable: (
      command: ReserveTable
    ) => Effect.Effect<ReservedTable, Refusal>;
    readonly clearReservation: (
      command: ClearReservation
    ) => Effect.Effect<TableId, Refusal>;
  }
>()("api/venue/ReservationCommands") {}

/** The only problem the VenueObject refuses a Reserved flag call for. */
const tableNotFound = () => Effect.fail(new TableNotFound());

const handlers = HttpApiBuilder.group(
  Api,
  "reservations",
  Effect.fnUntraced(function* (group) {
    const commands = yield* ReservationCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * The Venue, actor and a new correlation id, if the User is its Member in
     * D1 and `can()` allows `reserve-tables` there. A non-Member gets the same
     * 404 as a Venue that doesn't exist. The VenueObject checks again from
     * its own tables.
     */
    const command = Effect.fn("api.reservations.command")(function* (
      venueId: VenueId
    ) {
      const { user } = yield* CurrentUser;
      const found = yield* memberships.find({ userId: user.id, venueId });

      yield* WideEvent.annotate({ venue_id: venueId });

      if (Option.isNone(found)) {
        return yield* new VenueNotFound();
      }

      const facts = yield* memberships.venueFacts(venueId);

      yield* allowedOrNotAllowed(
        can(actorOfMembership(found.value), reserveTable, facts)
      );

      const correlationId = CorrelationId.make(yield* random.uuidV4());

      yield* WideEvent.annotate({ correlation_id: correlationId });

      return {
        venueId: found.value.venue.id,
        actorId: user.id,
        correlationId,
      };
    });

    return group.handleAll({
      reserveTable: Effect.fn("api.reservations.reserveTable")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .reserveTable(
            new ReserveTable({
              ...(yield* command(params.venueId)),
              tableId: params.tableId,
              note: payload.note,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              ReservationRejected: tableNotFound,
            })
          );
      }, Effect.scoped),
      clearReservation: Effect.fn("api.reservations.clearReservation")(
        function* ({ params }) {
          yield* commands
            .clearReservation(
              new ClearReservation({
                ...(yield* command(params.venueId)),
                tableId: params.tableId,
              })
            )
            .pipe(
              Effect.catchTags({
                CommandRefused: notAllowed,
                VenueGone: venueGone,
                ReservationRejected: tableNotFound,
              })
            );
        },
        Effect.scoped
      ),
    });
  })
);

/**
 * The `reservations` endpoints. Needs ReservationCommands, a SQL client on
 * D1 and SecureRandom.
 */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
