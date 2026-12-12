import { CancelledCounterSale, StartedCounterSale } from "@qulo/api";
import {
  BillId,
  can,
  cancelCounterSale as cancelCounterSaleAction,
  CorrelationId,
  counterSaleCancellable,
  CounterSaleCancelled,
  CounterSaleLabel,
  CounterSaleStarted,
  startCounterSale as startCounterSaleAction,
  UserId,
  VenueId,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { actorOf } from "./actors.ts";
import {
  appendEvents,
  CommandRefused,
  iso,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueGone,
} from "./commands.ts";
import {
  cancelCounterSaleRow,
  insertCounterSale,
  loadCounterSale,
} from "./counter-sale-rows.ts";
import { loadOrdersOf } from "./order-rows.ts";
import { envelopeOf } from "./table-commands.ts";

/**
 * The Counter sale can't be cancelled.
 *
 * - `counter-sale-not-found`: the Venue has no open Counter sale with this
 *   id. It may be cancelled already.
 * - `counter-sale-has-orders`: an Order on it isn't voided yet.
 */
export class CounterSaleRejected extends Schema.TaggedError<CounterSaleRejected>()(
  "CounterSaleRejected",
  {
    problem: Schema.Literals([
      "counter-sale-not-found",
      "counter-sale-has-orders",
    ]),
  }
) {}

/**
 * Start Counter Sale: opens a Bill with no Table or Session, for Orders sold
 * at the counter, with an optional label such as "Bar, Budi".
 */
export class StartCounterSale extends Schema.Class<StartCounterSale>(
  "StartCounterSale"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  label: Schema.OptionFromNullOr(CounterSaleLabel),
}) {}

/**
 * Cancel Counter Sale: closes an open Counter sale that owes nothing,
 * because it has no Orders or only voided ones.
 */
export class CancelCounterSale extends Schema.Class<CancelCounterSale>(
  "CancelCounterSale"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  billId: BillId,
}) {}

/** Names the call in the logs and resolves the actor. */
const actorFor = Effect.fn("VenueObject.counterSaleActor")(function* (
  command: { readonly venueId: VenueId; readonly actorId: UserId },
  annotations: Readonly<Record<string, string>>
) {
  yield* WideEvent.annotate({
    venue_id: command.venueId,
    actor_id: command.actorId,
    ...annotations,
  });

  return yield* actorOf(command.actorId);
});

/**
 * Start Counter Sale. In one transaction: checked by `can()` with the
 * Permission, it writes the `bills` row with no Session and
 * `CounterSaleStarted.v1`, which puts it on the Board's "Awaiting payment"
 * list.
 */
export const startCounterSale = Effect.fn("VenueObject.startCounterSale")(
  function* (command: StartCounterSale) {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;

    const actor = yield* actorFor(command, {
      correlation_id: command.correlationId,
      command: "StartCounterSale",
    });

    const now = yield* DateTime.now;
    const envelope = yield* envelopeOf(command, now);
    const billId = BillId.make(yield* random.uuidV7());

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* refuseUnless(
          can(actor, startCounterSaleAction, yield* loadVenueFacts())
        );

        yield* insertCounterSale({
          id: billId,
          label: command.label,
          openedAt: iso(now),
        });
        yield* appendEvents([
          CounterSaleStarted.make({
            ...envelope,
            payload: { billId, label: command.label },
          }),
        ]);

        yield* WideEvent.annotate({
          event_id: envelope.id,
          bill_id: billId,
        });
        yield* Effect.logInfo("Counter sale started");

        return StartedCounterSale.make({
          billId,
          label: command.label,
          openedAt: now,
        });
      })
    );
  },
  Effect.scoped
);

/**
 * Cancel Counter Sale. In one transaction: the Counter sale must be open,
 * its Bill not paid, checked by `can()` with the Permission, and every
 * Order on it voided. It marks the Bill cancelled with who and when, and
 * writes `CounterSaleCancelled.v1`, which takes it off the Board's
 * "Awaiting payment" list. The Bill and its Orders stay on record.
 */
export const cancelCounterSale = Effect.fn("VenueObject.cancelCounterSale")(
  function* (command: CancelCounterSale) {
    const sql = yield* SqlClient.SqlClient;

    const actor = yield* actorFor(command, {
      correlation_id: command.correlationId,
      command: "CancelCounterSale",
      bill_id: command.billId,
    });

    const now = yield* DateTime.now;
    const envelope = yield* envelopeOf(command, now);

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const sale = yield* loadCounterSale(command.billId);

        if (Option.isNone(sale) || sale.value.cancelled) {
          return yield* new CounterSaleRejected({
            problem: "counter-sale-not-found",
          });
        }

        yield* refuseUnless(
          can(
            actor,
            cancelCounterSaleAction(sale.value.paid),
            yield* loadVenueFacts()
          )
        );

        const orders = yield* loadOrdersOf(sale.value.id);

        if (
          !counterSaleCancellable(
            orders.map((order) => ({ voided: Option.isSome(order.voided) }))
          )
        ) {
          return yield* new CounterSaleRejected({
            problem: "counter-sale-has-orders",
          });
        }

        yield* cancelCounterSaleRow(sale.value.id, {
          at: iso(now),
          by: command.actorId,
        });
        yield* appendEvents([
          CounterSaleCancelled.make({
            ...envelope,
            payload: { billId: sale.value.id, label: sale.value.label },
          }),
        ]);

        yield* WideEvent.annotate({ event_id: envelope.id });
        yield* Effect.logInfo("Counter sale cancelled");

        return CancelledCounterSale.make({
          billId: sale.value.id,
          cancelledAt: now,
        });
      })
    );
  },
  Effect.scoped
);

/** Any refusal a Counter sale call can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | CounterSaleRejected;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof CounterSaleRejected;

/**
 * What a Counter sale call answers across the VenueObject's RPC boundary:
 * its value, or why it was refused. `to` runs inside the VenueObject, where
 * any other failure is a bug or an outage and dies. `from` runs in the
 * Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    CounterSaleRejected,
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

export const StartedCounterSaleOutcome = outcomeOf(StartedCounterSale);

export const CancelledCounterSaleOutcome = outcomeOf(CancelledCounterSale);
