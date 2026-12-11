import { Schema, SchemaTransformation } from "effect";

import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

/**
 * The most characters a Reserved flag's note holds (Proposed). It fits on a
 * Table's card on the Board, and is enough for a name and a time, such as
 * "Budi, 20:00, 4 people".
 */
export const reservationNoteMaxLength = 40;

/** A Reserved flag's note for staff, such as "Budi, 20:00". */
export const ReservationNote = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(reservationNoteMaxLength)
).pipe(Schema.brand("ReservationNote"));

export type ReservationNote = typeof ReservationNote.Type;

/** A Reserved flag's note as a person types it: trimmed on decode. */
export const ReservationNoteInput = Schema.String.pipe(
  Schema.decodeTo(ReservationNote, SchemaTransformation.trim())
);

/** The `can()` action for marking a Table as Reserved and clearing it. */
export const reserveTable: ActionOf<"ReserveTable"> = { _tag: "ReserveTable" };

/**
 * Whether a Membership may mark Tables as Reserved and clear them. The web
 * app uses it only to choose what to show. The VenueObject checks again.
 */
export const canReserveTables = (membership: Membership) =>
  can(actorOfMembership(membership), reserveTable, { demo: false }).allowed;
