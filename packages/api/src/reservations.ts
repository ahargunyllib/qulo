import {
  ReservationNote,
  ReservationNoteInput,
  TableId,
  Timestamp,
  VenueId,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpApi, HttpApiSchema } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { TableNotFound } from "./tables.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/**
 * A Table's Reserved flag: a note for staff, such as "Budi, 20:00", set at
 * `reservedAt` by the server clock. It has no countdown.
 */
export const Reservation = Schema.Struct({
  note: Schema.OptionFromNullOr(ReservationNote),
  reservedAt: Timestamp,
});

export type Reservation = typeof Reservation.Type;

/** A Table just marked as Reserved, or given a new note. */
export const ReservedTable = Schema.Struct({
  tableId: TableId,
  ...Reservation.fields,
});

export type ReservedTable = typeof ReservedTable.Type;

/** What a Member sends to mark a Table as Reserved: an optional note. */
export const ReserveTableInput = Schema.Struct({
  note: Schema.OptionFromNullOr(ReservationNoteInput),
});

/** For a Member with `reserve-tables`: the Reserved flag on a Table. */
export class ReservationsApiGroup extends HttpApiGroup.make("reservations")
  .add(
    // Marks an active Table as Reserved, Free or Playing, or changes the note
    // of one already Reserved.
    HttpApiEndpoint.put(
      "reserveTable",
      "/:venueId/tables/:tableId/reservation",
      {
        params: { venueId: VenueId, tableId: TableId },
        payload: ReserveTableInput,
        success: ReservedTable,
        error: [VenueNotFound, NotAllowed, TableNotFound],
      }
    )
  )
  .add(
    // Clears an active Table's Reserved flag. A Table that isn't Reserved
    // stays as it is.
    HttpApiEndpoint.delete(
      "clearReservation",
      "/:venueId/tables/:tableId/reservation",
      {
        params: { venueId: VenueId, tableId: TableId },
        success: HttpApiSchema.NoContent,
        error: [VenueNotFound, NotAllowed, TableNotFound],
      }
    )
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
