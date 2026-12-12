import type { BillView } from "@qulo/api";
import {
  Api,
  CounterSaleNotFound,
  CurrentUser,
  SessionNotFound,
  VenueNotFound,
} from "@qulo/api";
import type { VenueId } from "@qulo/domain";
import { actorOfMembership, can, viewBoard } from "@qulo/domain";
import { Context, Effect, Layer, Option } from "effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import type { BillRejected } from "./bill-commands.ts";
import { ReadCounterSaleBill, ReadSessionBill } from "./bill-commands.ts";
import type { CommandRefused, VenueGone } from "./commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "./http.ts";
import * as Memberships from "./memberships.ts";

type Refusal = CommandRefused | VenueGone | BillRejected;

/**
 * Reads Bills from a Venue's VenueObject, which keeps the Sessions, Bills
 * and Orders they are priced from (ADR 0002).
 */
export class BillReads extends Context.Service<
  BillReads,
  {
    readonly readSessionBill: (
      request: ReadSessionBill
    ) => Effect.Effect<BillView, Refusal>;
    readonly readCounterSaleBill: (
      request: ReadCounterSaleBill
    ) => Effect.Effect<BillView, Refusal>;
  }
>()("api/venue/BillReads") {}

/**
 * A Session's Bill the VenueObject refused, as the API answers it. A
 * Session's Bill is never a Counter sale's, so any other refusal is a bug.
 */
const sessionRejected = (rejected: BillRejected) =>
  rejected.problem === "session-not-found"
    ? Effect.fail(new SessionNotFound())
    : Effect.die(rejected);

/** A Counter sale's Bill the VenueObject refused, as `sessionRejected` does. */
const counterSaleRejected = (rejected: BillRejected) =>
  rejected.problem === "counter-sale-not-found"
    ? Effect.fail(new CounterSaleNotFound())
    : Effect.die(rejected);

const handlers = HttpApiBuilder.group(
  Api,
  "bills",
  Effect.fnUntraced(function* (group) {
    const reads = yield* BillReads;
    const memberships = yield* Memberships.Memberships;

    /**
     * The Venue and actor, if the User is its Member in D1 and may see the
     * Board there. A non-Member gets the same 404 as a Venue that doesn't
     * exist. The VenueObject checks again from its own tables.
     */
    const allowed = Effect.fn("api.bills.allowed")(function* (
      venueId: VenueId
    ) {
      const { user } = yield* CurrentUser;
      const found = yield* memberships.find({ userId: user.id, venueId });

      yield* Effect.annotateLogsScoped({ venue_id: venueId });

      if (Option.isNone(found)) {
        return yield* new VenueNotFound();
      }

      const facts = yield* memberships.venueFacts(venueId);

      yield* allowedOrNotAllowed(
        can(actorOfMembership(found.value), viewBoard, facts)
      );

      return { venueId: found.value.venue.id, actorId: user.id };
    });

    return group.handleAll({
      sessionBill: Effect.fn("api.bills.sessionBill")(function* ({ params }) {
        const who = yield* allowed(params.venueId);

        return yield* reads
          .readSessionBill(
            new ReadSessionBill({ ...who, sessionId: params.sessionId })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              BillRejected: sessionRejected,
            })
          );
      }, Effect.scoped),
      counterSaleBill: Effect.fn("api.bills.counterSaleBill")(function* ({
        params,
      }) {
        const who = yield* allowed(params.venueId);

        return yield* reads
          .readCounterSaleBill(
            new ReadCounterSaleBill({ ...who, billId: params.billId })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              BillRejected: counterSaleRejected,
            })
          );
      }, Effect.scoped),
    });
  })
);

/** The `bills` endpoints. Needs BillReads and a SQL client on D1. */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
