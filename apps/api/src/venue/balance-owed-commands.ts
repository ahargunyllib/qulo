import { BalanceOwedView, BalancesOwed } from "@qulo/api";
import type { Decision, VenueFacts } from "@qulo/domain";
import {
  BalanceOwedCollected,
  BalanceOwedId,
  BalanceOwedWrittenOff,
  balanceOwedLimits,
  businessDayOf,
  can,
  collect,
  collectBalanceOwedAction,
  CorrelationId,
  PaymentAmount,
  PaymentId,
  PaymentMethodName,
  Rupiah,
  UserId,
  VenueId,
  viewBoard,
  WriteOffReason,
  writeOffBalanceOwedAction,
} from "@qulo/domain";
import { DateTime, Effect, Option, Result, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { actorOf } from "./actors.ts";
import {
  insertBalanceWriteOff,
  insertCollection,
  loadBalanceOwed,
  loadOpenBalancesOwed,
} from "./balance-owed-rows.ts";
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
import { envelopeOf } from "./table-commands.ts";

/**
 * The Balance owed can't be collected or written off.
 *
 * - `balance-owed-not-found`: the Venue has no Balance owed with this id.
 * - `settled`: the customer owes nothing more: it was collected in full or
 *   written off.
 * - `changed`: what is left isn't what the Member saw. Another tablet may
 *   have recorded a Payment for it.
 * - The `CollectionProblem`s of `packages/domain`: `method-not-accepted`
 *   and `more-than-owed`.
 */
export class BalanceOwedRejected extends Schema.TaggedError<BalanceOwedRejected>()(
  "BalanceOwedRejected",
  {
    problem: Schema.Literals([
      "balance-owed-not-found",
      "settled",
      "changed",
      "method-not-accepted",
      "more-than-owed",
    ]),
  }
) {}

/** Read the open Balances owed, for any Member who may see the Board. */
export class ListBalancesOwed extends Schema.Class<ListBalancesOwed>(
  "ListBalancesOwed"
)({
  venueId: VenueId,
  actorId: UserId,
}) {}

/**
 * Collect Balance Owed: record a Payment for a Balance owed, in full or in
 * part. `left` is what the Member saw as still owed.
 */
export class CollectBalanceOwed extends Schema.Class<CollectBalanceOwed>(
  "CollectBalanceOwed"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  balanceOwedId: BalanceOwedId,
  left: Rupiah,
  method: PaymentMethodName,
  amount: PaymentAmount,
}) {}

/**
 * Write Off Balance Owed: give up what is left of a Balance owed, with a
 * reason. `left` is what the Member saw as still owed.
 */
export class WriteOffBalanceOwed extends Schema.Class<WriteOffBalanceOwed>(
  "WriteOffBalanceOwed"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  balanceOwedId: BalanceOwedId,
  left: Rupiah,
  reason: WriteOffReason,
}) {}

/** Names the call in the logs and resolves the actor. */
const actorFor = Effect.fn("VenueObject.balanceOwedActor")(function* (
  request: { readonly venueId: VenueId; readonly actorId: UserId },
  annotations: Readonly<Record<string, string>>
) {
  yield* WideEvent.annotate({
    venue_id: request.venueId,
    actor_id: request.actorId,
    ...annotations,
  });

  return yield* actorOf(request.actorId);
});

/**
 * The open Balances owed, newest first, at most 100, with what each one is
 * for and its collections so far. Any Member who may see the Board may see
 * them, as they see a paid Bill's Balance owed.
 */
export const listBalancesOwed = Effect.fn("VenueObject.listBalancesOwed")(
  function* (request: ListBalancesOwed) {
    const actor = yield* actorFor(request, {});

    yield* refuseUnless(can(actor, viewBoard, yield* loadVenueFacts()));

    const settings = yield* loadSettings();
    const open = yield* loadOpenBalancesOwed(balanceOwedLimits.listed);

    return BalancesOwed.make({
      timeZone: settings.timeZone,
      paymentMethods: settings.paymentMethods,
      ...open,
    });
  },
  Effect.scoped
);

/**
 * The open Balance owed a Command acts on, checked by `can()` with the
 * action's Permission. A settled one, or one whose `left` isn't what the
 * Member saw, is refused. Call it inside the Command's transaction.
 */
const openBalanceOwed = Effect.fn("VenueObject.openBalanceOwed")(function* (
  command: {
    readonly balanceOwedId: BalanceOwedId;
    readonly left: number;
  },
  allowed: (facts: VenueFacts) => Decision
) {
  const found = yield* loadBalanceOwed(command.balanceOwedId);

  if (Option.isNone(found)) {
    return yield* new BalanceOwedRejected({
      problem: "balance-owed-not-found",
    });
  }

  yield* refuseUnless(allowed(yield* loadVenueFacts()));

  if (found.value.left === 0) {
    return yield* new BalanceOwedRejected({ problem: "settled" });
  }

  if (found.value.left !== command.left) {
    return yield* new BalanceOwedRejected({ problem: "changed" });
  }

  return found.value;
});

/**
 * Collect Balance Owed. In one transaction: the Balance owed must exist,
 * checked by `can()` with `collect-balances-owed`, and still be owed, as
 * much as the Member saw. `collect` checks the Payment against what is left,
 * with the Payment methods the Venue accepts now. Records the Payment with
 * its method's name and the Business day by the Venue's time zone and
 * cutoff now, settles the Balance owed when nothing is left, and writes
 * `BalanceOwedCollected.v1`. The paid Bill never changes. Answers the
 * Balance owed with its history.
 */
export const collectBalanceOwed = Effect.fn("VenueObject.collectBalanceOwed")(
  function* (command: CollectBalanceOwed) {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;

    const actor = yield* actorFor(command, {
      correlation_id: command.correlationId,
      command: "CollectBalanceOwed",
      balance_owed_id: command.balanceOwedId,
    });

    const now = yield* DateTime.now;
    const envelope = yield* envelopeOf(command, now);
    const paymentId = PaymentId.make(yield* random.uuidV7());

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const owed = yield* openBalanceOwed(command, (facts) =>
          can(actor, collectBalanceOwedAction, facts)
        );

        const settings = yield* loadSettings();

        const collected = collect({
          left: owed.left,
          method: command.method,
          amount: command.amount,
          accepted: settings.paymentMethods,
        });

        if (Result.isFailure(collected)) {
          return yield* new BalanceOwedRejected({
            problem: collected.failure,
          });
        }

        const { method, amount, left } = collected.success;

        const businessDay = businessDayOf(now, {
          timeZone: settings.timeZone,
          cutoff: settings.businessDayCutoff,
        });

        yield* insertCollection({
          id: paymentId,
          balanceOwedId: owed.balanceOwedId,
          method,
          amount,
          businessDay,
          at: iso(now),
          by: command.actorId,
          left,
        });

        yield* appendEvents([
          BalanceOwedCollected.make({
            ...envelope,
            payload: {
              balanceOwedId: owed.balanceOwedId,
              billId: owed.billId,
              sessionId:
                owed.for.kind === "session"
                  ? Option.some(owed.for.sessionId)
                  : Option.none(),
              businessDay,
              paymentId,
              method,
              amount,
              left,
            },
          }),
        ]);

        yield* WideEvent.annotate({
          event_id: envelope.id,
          business_day: businessDay,
          amount,
          left,
        });
        yield* Effect.logInfo("Balance owed collected");

        // It was there a moment ago, in this transaction.
        return Option.getOrThrow(yield* loadBalanceOwed(owed.balanceOwedId));
      })
    );
  },
  Effect.scoped
);

/**
 * Write Off Balance Owed. In one transaction: the Balance owed must exist,
 * checked by `can()` with `record-write-offs`, and still be owed, as much as
 * the Member saw. Gives up all that is left as a Write-off with the reason
 * and the Business day now, which settles it, and writes
 * `BalanceOwedWrittenOff.v1`. The paid Bill never changes. Answers the
 * Balance owed with its history.
 */
export const writeOffBalanceOwed = Effect.fn("VenueObject.writeOffBalanceOwed")(
  function* (command: WriteOffBalanceOwed) {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;

    const actor = yield* actorFor(command, {
      correlation_id: command.correlationId,
      command: "WriteOffBalanceOwed",
      balance_owed_id: command.balanceOwedId,
    });

    const now = yield* DateTime.now;
    const envelope = yield* envelopeOf(command, now);
    const writeOffId = yield* random.uuidV7();

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const owed = yield* openBalanceOwed(command, (facts) =>
          can(actor, writeOffBalanceOwedAction, facts)
        );

        const settings = yield* loadSettings();

        const businessDay = businessDayOf(now, {
          timeZone: settings.timeZone,
          cutoff: settings.businessDayCutoff,
        });

        yield* insertBalanceWriteOff({
          id: writeOffId,
          billId: owed.billId,
          balanceOwedId: owed.balanceOwedId,
          amount: owed.left,
          reason: command.reason,
          businessDay,
          at: iso(now),
          by: command.actorId,
        });

        yield* appendEvents([
          BalanceOwedWrittenOff.make({
            ...envelope,
            payload: {
              balanceOwedId: owed.balanceOwedId,
              billId: owed.billId,
              sessionId:
                owed.for.kind === "session"
                  ? Option.some(owed.for.sessionId)
                  : Option.none(),
              businessDay,
              amount: owed.left,
              reason: command.reason,
            },
          }),
        ]);

        yield* WideEvent.annotate({
          event_id: envelope.id,
          business_day: businessDay,
          amount: owed.left,
        });
        yield* Effect.logInfo("Balance owed written off");

        // It was there a moment ago, in this transaction.
        return Option.getOrThrow(yield* loadBalanceOwed(owed.balanceOwedId));
      })
    );
  },
  Effect.scoped
);

/** Any refusal a Balance owed call can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | BalanceOwedRejected;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof BalanceOwedRejected;

/**
 * What a Balance owed call answers across the VenueObject's RPC boundary:
 * its value, or why it was refused. `to` runs inside the VenueObject, where
 * any other failure is a bug or an outage and dies. `from` runs in the
 * Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    BalanceOwedRejected,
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

export const BalancesOwedOutcome = outcomeOf(BalancesOwed);

export const BalanceOwedOutcome = outcomeOf(BalanceOwedView);
