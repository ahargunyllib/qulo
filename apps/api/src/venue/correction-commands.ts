import { BillView, PaidBills } from "@qulo/api";
import {
  BillCorrected,
  BillId,
  BusinessDay,
  businessDayOf,
  can,
  CorrectionId,
  CorrectionInput,
  correctionBusinessDay,
  correctionLimits,
  CorrectionReason,
  CorrelationId,
  correct,
  correctBill as correctBillAction,
  PaymentId,
  UserId,
  VenueId,
  viewBoard,
} from "@qulo/domain";
import { DateTime, Effect, Option, Result, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { actorOf } from "./actors.ts";
import { paidBillState, paidBillView } from "./bill-commands.ts";
import { loadBillDiscount } from "./bill-rows.ts";
import {
  appendEvents,
  CommandRefused,
  iso,
  loadSettings,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueGone,
} from "./commands.ts";
import { insertCorrection, loadPaidBills } from "./correction-rows.ts";
import { envelopeOf } from "./table-commands.ts";

/**
 * The Correction can't be made.
 *
 * - `bill-not-found`: the Venue has no Bill with this id, or it is a
 *   cancelled Counter sale.
 * - `changed`: the Bill has more Corrections than the Member saw. Another
 *   tablet may have corrected it.
 * - The `CorrectionProblem`s of `packages/domain`: `method-not-accepted`,
 *   `refund-too-large`, `payment-not-found`, `same-method` and
 *   `below-zero`.
 */
export class CorrectionRejected extends Schema.TaggedError<CorrectionRejected>()(
  "CorrectionRejected",
  {
    problem: Schema.Literals([
      "bill-not-found",
      "changed",
      "method-not-accepted",
      "refund-too-large",
      "payment-not-found",
      "same-method",
      "below-zero",
    ]),
  }
) {}

/**
 * Read the Bills paid on a Business day, or today's without one, for any
 * Member who may see the Board.
 */
export class ListPaidBills extends Schema.Class<ListPaidBills>("ListPaidBills")(
  {
    venueId: VenueId,
    actorId: UserId,
    businessDay: Schema.OptionFromNullOr(BusinessDay),
  }
) {}

/**
 * Correct Bill: add a Correction to a paid Bill, with a reason.
 * `corrections` is how many Corrections the Member saw on it.
 */
export class CorrectBill extends Schema.Class<CorrectBill>("CorrectBill")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  billId: BillId,
  corrections: Schema.Int,
  correction: CorrectionInput,
  reason: CorrectionReason,
}) {}

/**
 * The Bills paid on a Business day, newest first, at most 200. Without a
 * day, today's, by the Venue's time zone and cutoff now. Any Member who may
 * see the Board may see them, as they see a paid Bill.
 */
export const listPaidBills = Effect.fn("VenueObject.listPaidBills")(function* (
  request: ListPaidBills
) {
  yield* WideEvent.annotate({
    venue_id: request.venueId,
    actor_id: request.actorId,
  });

  const actor = yield* actorOf(request.actorId);

  yield* refuseUnless(can(actor, viewBoard, yield* loadVenueFacts()));

  const settings = yield* loadSettings();

  const today = businessDayOf(yield* DateTime.now, {
    timeZone: settings.timeZone,
    cutoff: settings.businessDayCutoff,
  });

  const businessDay = Option.getOrElse(request.businessDay, () => today);
  const paid = yield* loadPaidBills(businessDay, correctionLimits.listed);

  return PaidBills.make({
    timeZone: settings.timeZone,
    businessDay,
    today,
    ...paid,
  });
}, Effect.scoped);

/**
 * Correct Bill. In one transaction: the Bill must exist, and not be a
 * cancelled Counter sale, and `can()` checks `correct-bills` and that the
 * Bill is paid. It must have as many Corrections as the Member saw. `correct`
 * checks the Correction against what the Bill took in, its total and its
 * Payments, with the Payment methods the Venue accepts now. Records the
 * Correction with the Business day it counts toward, as the "Corrections
 * count toward" Venue setting says, and writes `BillCorrected.v1`. The
 * Lines and Payments kept when the Bill closed never change. Answers the
 * paid Bill with its Corrections.
 */
export const correctBill = Effect.fn("VenueObject.correctBill")(function* (
  command: CorrectBill
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  yield* WideEvent.annotate({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    command: "CorrectBill",
    bill_id: command.billId,
    correction_kind: command.correction.kind,
  });

  const actor = yield* actorOf(command.actorId);
  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);
  const correctionId = CorrectionId.make(yield* random.uuidV7());
  const paymentId = PaymentId.make(yield* random.uuidV7());

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const bill = yield* loadBillDiscount(command.billId);

      if (Option.isNone(bill) || bill.value.cancelled) {
        return yield* new CorrectionRejected({ problem: "bill-not-found" });
      }

      const { id, sessionId, paid } = bill.value;

      yield* refuseUnless(
        can(actor, correctBillAction(paid), yield* loadVenueFacts())
      );

      const state = yield* paidBillState(id);

      if (state.corrections.length !== command.corrections) {
        return yield* new CorrectionRejected({ problem: "changed" });
      }

      const settings = yield* loadSettings();

      const corrected = correct({
        correction: command.correction,
        money: state.corrected,
        payments: state.payments,
        accepted: settings.paymentMethods,
        paymentId,
      });

      if (Result.isFailure(corrected)) {
        return yield* new CorrectionRejected({ problem: corrected.failure });
      }

      const correction = corrected.success;

      const businessDay = correctionBusinessDay({
        countToward: settings.correctionsCountToward,
        now,
        timeZone: settings.timeZone,
        cutoff: settings.businessDayCutoff,
        billBusinessDay: state.stored.businessDay,
      });

      const total =
        state.corrected.total +
        (correction.kind === "price-fix" ? correction.amount : 0);

      yield* insertCorrection({
        id: correctionId,
        billId: id,
        correction,
        reason: command.reason,
        businessDay,
        at: iso(now),
        by: command.actorId,
      });

      yield* appendEvents([
        BillCorrected.make({
          ...envelope,
          payload: {
            correctionId,
            billId: id,
            sessionId,
            businessDay,
            billBusinessDay: state.stored.businessDay,
            correction,
            reason: command.reason,
            total,
          },
        }),
      ]);

      yield* WideEvent.annotate({
        event_id: envelope.id,
        business_day: businessDay,
        amount: correction.amount,
        total,
      });
      yield* Effect.logInfo("Bill corrected");

      return yield* paidBillView(id, sessionId);
    })
  );
}, Effect.scoped);

/** Any refusal a Correction call can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | CorrectionRejected;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof CorrectionRejected;

/**
 * What a Correction call answers across the VenueObject's RPC boundary:
 * its value, or why it was refused. `to` runs inside the VenueObject, where
 * any other failure is a bug or an outage and dies. `from` runs in the
 * Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    CorrectionRejected,
  ]);

  const encode = Schema.encodeEffect(schema);
  const decode = Schema.decodeEffect(schema);

  return {
    to: <E, R>(effect: Effect.Effect<A, Refusal | E, R>) =>
      requireVenue().pipe(
        Effect.andThen(effect),
        Effect.map((done) => ({ _tag: "Done" as const, value: done })),
        Effect.catchIf(
          (failure): failure is Refusal => isRefusal(failure),
          Effect.succeed
        ),
        Effect.flatMap(encode),
        Effect.orDie
      ),
    from: (encoded: typeof schema.Encoded) =>
      decode(encoded).pipe(
        Effect.orDie,
        Effect.flatMap((decoded) =>
          decoded._tag === "Done"
            ? Effect.succeed(decoded.value)
            : Effect.fail(decoded)
        )
      ),
  };
};

export const PaidBillsOutcome = outcomeOf(PaidBills);

export const CorrectedBillOutcome = outcomeOf(BillView);
