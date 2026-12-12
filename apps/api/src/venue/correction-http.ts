import type { BillView, PaidBills } from "@qulo/api";
import {
  Api,
  BillCorrectionsChanged,
  BillNotFound,
  CorrectionRefused,
  CurrentUser,
  VenueNotFound,
} from "@qulo/api";
import type { Action, UserId, VenueId } from "@qulo/domain";
import {
  actorOfMembership,
  can,
  correctBill,
  correctionProblemText,
  CorrelationId,
  viewBoard,
} from "@qulo/domain";
import { Context, Effect, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as WideEvent from "../wide-event.ts";
import { billActors, namedBill } from "./bill-http.ts";
import type { CommandRefused, VenueGone } from "./commands.ts";
import type { CorrectionRejected } from "./correction-commands.ts";
import { CorrectBill, ListPaidBills } from "./correction-commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "./http.ts";
import * as Memberships from "./memberships.ts";

type Refusal = CommandRefused | VenueGone | CorrectionRejected;

/**
 * Reads the paid Bills of a Business day from a Venue's VenueObject, and
 * sends it the Command that corrects one. The Worker never writes a Bill
 * itself (ADR 0002).
 */
export class CorrectionCommands extends Context.Service<
  CorrectionCommands,
  {
    readonly listPaidBills: (
      request: ListPaidBills
    ) => Effect.Effect<PaidBills, Refusal>;
    readonly correctBill: (
      command: CorrectBill
    ) => Effect.Effect<BillView, Refusal>;
  }
>()("api/venue/CorrectionCommands") {}

/** A Correction the VenueObject refused, as the API answers it. */
const correctionRejected = (refusal: CorrectionRejected) => {
  switch (refusal.problem) {
    case "bill-not-found": {
      return Effect.fail(new BillNotFound());
    }

    case "changed": {
      return Effect.fail(new BillCorrectionsChanged());
    }

    case "method-not-accepted":
    case "refund-too-large":
    case "payment-not-found":
    case "same-method":
    case "below-zero": {
      return Effect.fail(
        new CorrectionRefused({
          problem: refusal.problem,
          message: correctionProblemText(refusal.problem),
        })
      );
    }

    default: {
      return refusal.problem satisfies never;
    }
  }
};

const handlers = HttpApiBuilder.group(
  Api,
  "corrections",
  Effect.fnUntraced(function* (group) {
    const commands = yield* CorrectionCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * The Venue and actor, if the User is its Member in D1 and `can()`
     * allows the action there. A non-Member gets the same 404 as a Venue
     * that doesn't exist. The VenueObject checks again from its own tables.
     */
    const allowed = Effect.fn("api.corrections.allowed")(function* (
      venueId: VenueId,
      action: Action
    ) {
      const { user } = yield* CurrentUser;
      const found = yield* memberships.find({ userId: user.id, venueId });

      yield* WideEvent.annotate({ venue_id: venueId });

      if (Option.isNone(found)) {
        return yield* new VenueNotFound();
      }

      const facts = yield* memberships.venueFacts(venueId);

      yield* allowedOrNotAllowed(
        can(actorOfMembership(found.value), action, facts)
      );

      return { venueId: found.value.venue.id, actorId: user.id };
    });

    /** Their name, or their email without one, for each User. */
    const namesOf = Effect.fn("api.corrections.namesOf")(function* (
      actorIds: readonly UserId[]
    ) {
      const people = yield* memberships.people([...new Set(actorIds)]);

      return (actorId: UserId) =>
        Option.map(Option.fromUndefinedOr(people.get(actorId)), (person) =>
          Option.getOrElse(person.name, () => person.email)
        );
    });

    return group.handleAll({
      paidBills: Effect.fn("api.corrections.paidBills")(function* ({
        params,
        query,
      }) {
        const who = yield* allowed(params.venueId, viewBoard);

        const paid = yield* commands
          .listPaidBills(
            new ListPaidBills({
              ...who,
              businessDay: Option.fromUndefinedOr(query.businessDay),
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              // Listing corrects nothing, so this is a bug.
              CorrectionRejected: Effect.die,
            })
          );

        const nameOf = yield* namesOf(paid.bills.map((bill) => bill.paidBy));

        return {
          ...paid,
          bills: paid.bills.map((bill) => ({
            ...bill,
            paidByName: nameOf(bill.paidBy),
          })),
        };
      }, Effect.scoped),
      correctBill: Effect.fn("api.corrections.correctBill")(function* ({
        params,
        payload,
      }) {
        // The Worker can't see the Bill, so it checks only the Permission
        // here. The VenueObject checks it again with whether it is paid.
        const who = yield* allowed(params.venueId, correctBill(true));

        const correlationId = CorrelationId.make(yield* random.uuidV4());

        yield* WideEvent.annotate({ correlation_id: correlationId });

        const bill = yield* commands
          .correctBill(
            new CorrectBill({
              ...who,
              correlationId,
              billId: params.billId,
              corrections: payload.corrections,
              correction: payload.correction,
              reason: payload.reason,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              CorrectionRejected: correctionRejected,
            })
          );

        return namedBill(bill, yield* namesOf(billActors(bill)));
      }, Effect.scoped),
    });
  })
);

/**
 * The `corrections` endpoints. Needs CorrectionCommands, a SQL client on D1
 * and SecureRandom.
 */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
