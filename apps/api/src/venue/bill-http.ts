import type { BillView } from "@qulo/api";
import {
  Api,
  BillNotFound,
  CounterSaleNotFound,
  CurrentUser,
  DiscountUnchanged,
  SessionNotFound,
  VenueNotFound,
} from "@qulo/api";
import type { Action, VenueId } from "@qulo/domain";
import {
  actorOfMembership,
  applyDiscount,
  can,
  CorrelationId,
  viewBoard,
} from "@qulo/domain";
import { Context, Effect, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import type { BillRejected } from "./bill-commands.ts";
import {
  ApplyDiscount,
  ReadCounterSaleBill,
  ReadSessionBill,
} from "./bill-commands.ts";
import type { CommandRefused, VenueGone } from "./commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "./http.ts";
import * as Memberships from "./memberships.ts";

type Refusal = CommandRefused | VenueGone | BillRejected;

/**
 * Reads Bills from a Venue's VenueObject, which keeps the Sessions, Bills
 * and Orders they are priced from, and sends it the Commands that change a
 * Bill's discount. The Worker never writes Bills itself (ADR 0002).
 */
export class BillCommands extends Context.Service<
  BillCommands,
  {
    readonly readSessionBill: (
      request: ReadSessionBill
    ) => Effect.Effect<BillView, Refusal>;
    readonly readCounterSaleBill: (
      request: ReadCounterSaleBill
    ) => Effect.Effect<BillView, Refusal>;
    readonly applyDiscount: (
      command: ApplyDiscount
    ) => Effect.Effect<BillView, Refusal>;
  }
>()("api/venue/BillCommands") {}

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

/** A discount the VenueObject refused, as `sessionRejected` does. */
const discountRejected = (rejected: BillRejected) => {
  switch (rejected.problem) {
    case "bill-not-found": {
      return Effect.fail(new BillNotFound());
    }

    case "discount-unchanged": {
      return Effect.fail(new DiscountUnchanged());
    }

    // The discount names a Bill by its id, never a Session or a Counter
    // sale, so these are bugs.
    case "session-not-found":
    case "counter-sale-not-found": {
      return Effect.die(rejected);
    }

    default: {
      return rejected.problem satisfies never;
    }
  }
};

const handlers = HttpApiBuilder.group(
  Api,
  "bills",
  Effect.fnUntraced(function* (group) {
    const reads = yield* BillCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * The Venue and actor, if the User is its Member in D1 and `can()`
     * allows the action there: seeing the Board, to read a Bill. A
     * non-Member gets the same 404 as a Venue that doesn't exist. The
     * VenueObject checks again from its own tables.
     */
    const allowed = Effect.fn("api.bills.allowed")(function* (
      venueId: VenueId,
      action: Action = viewBoard
    ) {
      const { user } = yield* CurrentUser;
      const found = yield* memberships.find({ userId: user.id, venueId });

      yield* Effect.annotateLogsScoped({ venue_id: venueId });

      if (Option.isNone(found)) {
        return yield* new VenueNotFound();
      }

      const facts = yield* memberships.venueFacts(venueId);

      yield* allowedOrNotAllowed(
        can(actorOfMembership(found.value), action, facts)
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
      applyDiscount: Effect.fn("api.bills.applyDiscount")(function* ({
        params,
        payload,
      }) {
        // The Worker can't see the Bill, so it checks only the Permission
        // here. The VenueObject checks it again with whether it is paid.
        const who = yield* allowed(params.venueId, applyDiscount(false));
        const correlationId = CorrelationId.make(yield* random.uuidV4());

        yield* Effect.annotateLogsScoped({ correlation_id: correlationId });

        return yield* reads
          .applyDiscount(
            new ApplyDiscount({
              ...who,
              correlationId,
              billId: params.billId,
              discount: payload.discount,
              reason: payload.reason,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              BillRejected: discountRejected,
            })
          );
      }, Effect.scoped),
    });
  })
);

/** The `bills` endpoints. Needs BillCommands and a SQL client on D1. */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
