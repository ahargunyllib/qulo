import type { BillView } from "@qulo/api";
import {
  Api,
  BillAlreadyPaid,
  BillNotFound,
  BillTotalChanged,
  CounterSaleNotFound,
  CurrentUser,
  DiscountUnchanged,
  LineNotFound,
  LineNotPriced,
  OrderAlreadyVoided,
  OrderNotFound,
  OverrideUnchanged,
  PaymentRefused,
  SessionNotFound,
  SessionStillPlaying,
  VenueNotFound,
} from "@qulo/api";
import type { Action, UserId, VenueId } from "@qulo/domain";
import {
  actorOfMembership,
  applyDiscount,
  can,
  CorrelationId,
  overrideLineAction,
  overrideOrderAction,
  paymentProblemText,
  recordPayment,
  viewBoard,
} from "@qulo/domain";
import { Context, Effect, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as WideEvent from "../wide-event.ts";
import { historyActors, namedHistory } from "./balance-owed-http.ts";
import type { BillRejected } from "./bill-commands.ts";
import {
  ApplyDiscount,
  OverrideLine,
  OverrideOrder,
  PayBill,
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
 * Bill's discount, make Overrides of its Lines and Orders, and pay it. The
 * Worker never writes Bills itself (ADR 0002).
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
    readonly overrideOrder: (
      command: OverrideOrder
    ) => Effect.Effect<BillView, Refusal>;
    readonly overrideLine: (
      command: OverrideLine
    ) => Effect.Effect<BillView, Refusal>;
    readonly payBill: (command: PayBill) => Effect.Effect<BillView, Refusal>;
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

    // The discount names a Bill by its id, never a Session, a Counter sale
    // or an Order, and makes no Override, so these are bugs.
    case "session-not-found":
    case "counter-sale-not-found":
    case "order-not-found":
    case "line-not-found":
    case "not-priced":
    case "order-voided":
    case "unchanged":
    case "already-paid":
    case "session-running":
    case "total-changed":
    case "method-not-accepted":
    case "short":
    case "not-short":
    case "tip-too-large": {
      return Effect.die(rejected);
    }

    default: {
      return rejected.problem satisfies never;
    }
  }
};

/** An Override of an Order the VenueObject refused, as `sessionRejected` does. */
const orderOverrideRejected = (rejected: BillRejected) => {
  switch (rejected.problem) {
    case "order-not-found": {
      return Effect.fail(new OrderNotFound());
    }

    case "order-voided": {
      return Effect.fail(new OrderAlreadyVoided());
    }

    case "unchanged": {
      return Effect.fail(new OverrideUnchanged());
    }

    // An Override of an Order names the Order, never a Session, a Counter
    // sale, a Bill or a Line, and changes no discount, so these are bugs.
    case "session-not-found":
    case "counter-sale-not-found":
    case "bill-not-found":
    case "discount-unchanged":
    case "line-not-found":
    case "not-priced":
    case "already-paid":
    case "session-running":
    case "total-changed":
    case "method-not-accepted":
    case "short":
    case "not-short":
    case "tip-too-large": {
      return Effect.die(rejected);
    }

    default: {
      return rejected.problem satisfies never;
    }
  }
};

/** An Override of a Line the VenueObject refused, as `sessionRejected` does. */
const lineOverrideRejected = (rejected: BillRejected) => {
  switch (rejected.problem) {
    case "bill-not-found": {
      return Effect.fail(new BillNotFound());
    }

    case "line-not-found": {
      return Effect.fail(new LineNotFound());
    }

    case "not-priced": {
      return Effect.fail(new LineNotPriced());
    }

    case "unchanged": {
      return Effect.fail(new OverrideUnchanged());
    }

    // An Override of a Line names the Bill, never a Session, a Counter sale
    // or an Order, and changes no discount, so these are bugs.
    case "session-not-found":
    case "counter-sale-not-found":
    case "discount-unchanged":
    case "order-not-found":
    case "order-voided":
    case "already-paid":
    case "session-running":
    case "total-changed":
    case "method-not-accepted":
    case "short":
    case "not-short":
    case "tip-too-large": {
      return Effect.die(rejected);
    }

    default: {
      return rejected.problem satisfies never;
    }
  }
};

/** A payment the VenueObject refused, as `sessionRejected` does. */
const paymentRejected = (rejected: BillRejected) => {
  switch (rejected.problem) {
    case "bill-not-found": {
      return Effect.fail(new BillNotFound());
    }

    case "already-paid": {
      return Effect.fail(new BillAlreadyPaid());
    }

    case "session-running": {
      return Effect.fail(new SessionStillPlaying());
    }

    case "total-changed": {
      return Effect.fail(new BillTotalChanged());
    }

    case "method-not-accepted":
    case "short":
    case "not-short":
    case "tip-too-large": {
      return Effect.fail(
        new PaymentRefused({
          problem: rejected.problem,
          message: paymentProblemText(rejected.problem),
        })
      );
    }

    // Paying names a Bill by its id, never a Session, a Counter sale or an
    // Order, and makes no Override or discount, so these are bugs.
    case "session-not-found":
    case "counter-sale-not-found":
    case "discount-unchanged":
    case "order-not-found":
    case "line-not-found":
    case "not-priced":
    case "order-voided":
    case "unchanged": {
      return Effect.die(rejected);
    }

    default: {
      return rejected.problem satisfies never;
    }
  }
};

/**
 * Who made each Override on the Bill, who paid it, who collected or wrote
 * off its Balance owed, and who made each Correction.
 */
export const billActors = (bill: BillView) => [
  ...bill.overrides.map((override) => override.actorId),
  ...Option.toArray(bill.paid).flatMap((paid) => [
    paid.paidBy,
    ...Option.toArray(paid.balanceOwed).flatMap(historyActors),
    ...paid.corrections.map((correction) => correction.correctedBy),
  ]),
];

/**
 * The Bill with each actor's name, from `nameOf`: their name, or their
 * email without one. A deleted account has neither.
 */
export const namedBill = (
  bill: BillView,
  nameOf: (actorId: UserId) => Option.Option<string>
): BillView => ({
  ...bill,
  overrides: bill.overrides.map((override) => ({
    ...override,
    actorName: nameOf(override.actorId),
  })),
  paid: Option.map(bill.paid, (paid) => ({
    ...paid,
    paidByName: nameOf(paid.paidBy),
    balanceOwed: Option.map(paid.balanceOwed, (owed) =>
      namedHistory(owed, nameOf)
    ),
    corrections: paid.corrections.map((correction) => ({
      ...correction,
      correctedByName: nameOf(correction.correctedBy),
    })),
  })),
});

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

    /** Names every actor on the Bill, from D1. */
    const withNames = Effect.fn("api.bills.withNames")(function* (
      bill: BillView
    ) {
      const actorIds = billActors(bill);

      if (actorIds.length === 0) {
        return bill;
      }

      const people = yield* memberships.people([...new Set(actorIds)]);

      return namedBill(bill, (actorId) =>
        Option.map(Option.fromUndefinedOr(people.get(actorId)), (person) =>
          Option.getOrElse(person.name, () => person.email)
        )
      );
    });

    /** A new correlation id for a Command, in the logs. */
    const correlated = Effect.fn("api.bills.correlated")(function* () {
      const correlationId = CorrelationId.make(yield* random.uuidV4());

      yield* WideEvent.annotate({ correlation_id: correlationId });

      return correlationId;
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
            }),
            Effect.flatMap(withNames)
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
            }),
            Effect.flatMap(withNames)
          );
      }, Effect.scoped),
      applyDiscount: Effect.fn("api.bills.applyDiscount")(function* ({
        params,
        payload,
      }) {
        // The Worker can't see the Bill, so it checks only the Permission
        // here. The VenueObject checks it again with whether it is paid.
        const who = yield* allowed(params.venueId, applyDiscount(false));

        return yield* reads
          .applyDiscount(
            new ApplyDiscount({
              ...who,
              correlationId: yield* correlated(),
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
            }),
            Effect.flatMap(withNames)
          );
      }, Effect.scoped),
      overrideOrder: Effect.fn("api.bills.overrideOrder")(function* ({
        params,
        payload,
      }) {
        // The Worker can't see the Bill, so it checks only the Permission
        // here. The VenueObject checks it again with whether it is paid.
        const who = yield* allowed(params.venueId, overrideOrderAction(false));

        return yield* reads
          .overrideOrder(
            new OverrideOrder({
              ...who,
              correlationId: yield* correlated(),
              orderId: params.orderId,
              unitPrice: payload.unitPrice,
              quantity: payload.quantity,
              reason: payload.reason,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              BillRejected: orderOverrideRejected,
            }),
            Effect.flatMap(withNames)
          );
      }, Effect.scoped),
      overrideLine: Effect.fn("api.bills.overrideLine")(function* ({
        params,
        payload,
      }) {
        // As for an Order: the VenueObject checks again with the Bill.
        const who = yield* allowed(params.venueId, overrideLineAction(false));

        return yield* reads
          .overrideLine(
            new OverrideLine({
              ...who,
              correlationId: yield* correlated(),
              billId: params.billId,
              line: payload.line,
              amount: payload.amount,
              reason: payload.reason,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              BillRejected: lineOverrideRejected,
            }),
            Effect.flatMap(withNames)
          );
      }, Effect.scoped),
      payBill: Effect.fn("api.bills.payBill")(function* ({ params, payload }) {
        // As for a discount: the VenueObject checks again with the Bill, and
        // checks a Balance owed's or a Write-off's own Permission.
        const who = yield* allowed(params.venueId, recordPayment(false));

        return yield* reads
          .payBill(
            new PayBill({
              ...who,
              correlationId: yield* correlated(),
              billId: params.billId,
              total: payload.total,
              payments: payload.payments,
              tip: payload.tip,
              shortfall: payload.shortfall,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              BillRejected: paymentRejected,
            }),
            Effect.flatMap(withNames)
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
