import { VenueRates } from "@qulo/api";
import {
  byDate,
  can,
  CorrelationId,
  DateWindowsInput,
  LocalDate,
  manageRates,
  RateRuleProblem,
  RateRulesChanged,
  rateLimits,
  rateRulesOf,
  SavedSpecialDate,
  SpecialDateId,
  SpecialDateName,
  SpecialDateRemoved,
  SpecialDateSaved,
  TableTypeId,
  TableTypeRates,
  TimeWindow,
  UserId,
  validateRateRules,
  VenueId,
  WeeklyInput,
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
import { insertRates, loadRates, loadRatesOf } from "./rate-rows.ts";
import { envelopeOf } from "./table-commands.ts";
import { loadTableTypes } from "./table-rows.ts";

/**
 * The Rate rules or Special date can't be saved or removed.
 *
 * - `table-type-not-found`: no active Table type has this id.
 * - `rates-missing`: the Table type has no Rate rules yet, so it can't have
 *   Special dates.
 * - `special-date-not-found`: the Table type has no Special date with this id.
 * - `special-date-taken`: the Table type has another Special date on the date.
 * - `too-many-special-dates`: the Table type has as many as it can keep.
 */
export class RateRejected extends Schema.TaggedError<RateRejected>()(
  "RateRejected",
  {
    problem: Schema.Literals([
      "table-type-not-found",
      "rates-missing",
      "special-date-not-found",
      "special-date-taken",
      "too-many-special-dates",
    ]),
  }
) {}

/** The Time windows leave a gap or overlap. Names each one. */
export class RateRulesNotCovered extends Schema.TaggedError<RateRulesNotCovered>()(
  "RateRulesNotCovered",
  { problems: Schema.Array(RateRuleProblem) }
) {}

/** The active Table types and their Rate rules, for an actor who can manage them. */
export class ListRates extends Schema.Class<ListRates>("ListRates")({
  venueId: VenueId,
  actorId: UserId,
}) {}

/** Save Rate rules: a Table type's weekly Time windows. */
export class SaveRateRules extends Schema.Class<SaveRateRules>("SaveRateRules")(
  {
    venueId: VenueId,
    actorId: UserId,
    correlationId: CorrelationId,
    tableTypeId: TableTypeId,
    weekly: WeeklyInput,
  }
) {}

/** Save Special date: add one, or edit one when `specialDateId` is set. */
export class SaveSpecialDate extends Schema.Class<SaveSpecialDate>(
  "SaveSpecialDate"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  tableTypeId: TableTypeId,
  specialDateId: Schema.OptionFromNullOr(SpecialDateId),
  date: LocalDate,
  name: Schema.OptionFromNullOr(SpecialDateName),
  windows: DateWindowsInput,
}) {}

/** Remove Special date: the weekly windows price its date again. */
export class RemoveSpecialDate extends Schema.Class<RemoveSpecialDate>(
  "RemoveSpecialDate"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  tableTypeId: TableTypeId,
  specialDateId: SpecialDateId,
}) {}

/**
 * Every Command here starts the same way: it names itself in the logs,
 * resolves the actor from the VenueObject's own tables and checks
 * `manage-rates` through `can()`.
 */
const allowed = Effect.fn("VenueObject.manageRates")(function* (
  request: { readonly venueId: VenueId; readonly actorId: UserId },
  annotations: Readonly<Record<string, string>>
) {
  yield* WideEvent.annotate({
    venue_id: request.venueId,
    actor_id: request.actorId,
    ...annotations,
  });

  const actor = yield* actorOf(request.actorId);

  yield* refuseUnless(can(actor, manageRates, yield* loadVenueFacts()));
});

/** The active Table type of this id, or `table-type-not-found`. */
const requireTableType = Effect.fn("VenueObject.requireTableType")(function* (
  tableTypeId: TableTypeId
) {
  const found = (yield* loadTableTypes()).some(
    (type) => type.id === tableTypeId
  );

  return yield* found
    ? Effect.void
    : new RateRejected({ problem: "table-type-not-found" });
});

/**
 * Refuses rules that leave a gap or overlap, in the week or on any Special
 * date. The whole set is checked, so a save never leaves the Table type with
 * rules that don't cover every minute once.
 */
const requireCovered = (rates: TableTypeRates) => {
  const problems = validateRateRules(rateRulesOf(rates));

  return problems.length === 0
    ? Effect.void
    : Effect.fail(new RateRulesNotCovered({ problems }));
};

const encodeWeekly = Schema.encodeSync(Schema.Array(TimeWindow));

const sameWeekly = (a: readonly TimeWindow[], b: readonly TimeWindow[]) =>
  JSON.stringify(encodeWeekly(a)) === JSON.stringify(encodeWeekly(b));

/** The active Table types and their Rate rules. Seeing them goes with managing them. */
export const listRates = Effect.fn("VenueObject.listRates")(function* (
  request: ListRates
) {
  yield* allowed(request, {});

  return {
    tableTypes: yield* loadTableTypes(),
    rates: yield* loadRates(),
  };
}, Effect.scoped);

/**
 * Save Rate rules. The weekly windows, with the Special dates the Table type
 * already has, must cover every minute once. Writes a new version and
 * `RateRulesChanged.v1` in one transaction. The same windows write nothing.
 */
export const saveRateRules = Effect.fn("VenueObject.saveRateRules")(function* (
  command: SaveRateRules
) {
  const sql = yield* SqlClient.SqlClient;

  yield* allowed(command, {
    correlation_id: command.correlationId,
    command: "SaveRateRules",
    table_type_id: command.tableTypeId,
  });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* requireTableType(command.tableTypeId);

      const current = yield* loadRatesOf(command.tableTypeId);

      if (
        Option.exists(current, (rates) =>
          sameWeekly(rates.weekly, command.weekly)
        )
      ) {
        yield* Effect.logInfo("Rate rules unchanged");

        return Option.getOrThrow(current);
      }

      const saved = new TableTypeRates({
        tableTypeId: command.tableTypeId,
        version: Option.match(current, {
          onNone: () => 1,
          onSome: (rates) => rates.version + 1,
        }),
        savedAt: now,
        weekly: command.weekly,
        specialDates: Option.match(current, {
          onNone: () => [],
          onSome: (rates) => rates.specialDates,
        }),
      });

      yield* requireCovered(saved);
      yield* insertRates(saved, iso(now));
      yield* appendEvents([
        RateRulesChanged.make({
          ...envelope,
          payload: {
            tableTypeId: saved.tableTypeId,
            version: saved.version,
            weekly: saved.weekly,
            previous: Option.map(current, (rates) => ({
              weekly: rates.weekly,
            })),
          },
        }),
      ]);

      yield* WideEvent.annotate({
        event_id: envelope.id,
        version: saved.version,
        windows: saved.weekly.length,
      });
      yield* Effect.logInfo("Rate rules saved");

      return saved;
    })
  );
}, Effect.scoped);

/** Whether two Special dates say the same thing. */
const sameSpecialDate = (a: SavedSpecialDate, b: SavedSpecialDate) =>
  a.date === b.date &&
  Option.getOrNull(a.name) === Option.getOrNull(b.name) &&
  JSON.stringify(a.windows) === JSON.stringify(b.windows);

/**
 * Save Special date. The Table type needs Rate rules first, and has at most
 * one Special date per date. Its windows must cover the date once. Writes a
 * new version and `SpecialDateSaved.v1` in one transaction. An edit that
 * changes nothing writes nothing.
 */
export const saveSpecialDate = Effect.fn("VenueObject.saveSpecialDate")(
  function* (command: SaveSpecialDate) {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;

    yield* allowed(command, {
      correlation_id: command.correlationId,
      command: "SaveSpecialDate",
      table_type_id: command.tableTypeId,
      special_date_id: Option.getOrElse(command.specialDateId, () => "new"),
    });

    const now = yield* DateTime.now;
    const envelope = yield* envelopeOf(command, now);
    const newId = SpecialDateId.make(yield* random.uuidV7());

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* requireTableType(command.tableTypeId);

        const found = yield* loadRatesOf(command.tableTypeId);

        // Without Rate rules, the Table type has no Special date to edit.
        if (Option.isNone(found)) {
          return yield* new RateRejected({
            problem: Option.isSome(command.specialDateId)
              ? "special-date-not-found"
              : "rates-missing",
          });
        }

        const current = found.value;

        const previous = Option.match(command.specialDateId, {
          onNone: () => Option.some(Option.none<SavedSpecialDate>()),
          onSome: (id) =>
            Option.map(
              Option.fromNullishOr(
                current.specialDates.find((special) => special.id === id)
              ),
              Option.some
            ),
        });

        if (Option.isNone(previous)) {
          return yield* new RateRejected({ problem: "special-date-not-found" });
        }

        const id = Option.getOrElse(command.specialDateId, () => newId);

        const special = new SavedSpecialDate({
          id,
          date: command.date,
          name: command.name,
          windows: command.windows,
        });

        const others = current.specialDates.filter(
          (candidate) => candidate.id !== id
        );

        if (others.some((other) => other.date === special.date)) {
          return yield* new RateRejected({ problem: "special-date-taken" });
        }

        if (
          Option.isNone(previous.value) &&
          current.specialDates.length >= rateLimits.specialDates
        ) {
          return yield* new RateRejected({ problem: "too-many-special-dates" });
        }

        if (
          Option.exists(previous.value, (before) =>
            sameSpecialDate(before, special)
          )
        ) {
          yield* Effect.logInfo("Special date unchanged");

          return current;
        }

        const saved = new TableTypeRates({
          tableTypeId: current.tableTypeId,
          weekly: current.weekly,
          version: current.version + 1,
          savedAt: now,
          specialDates: byDate([...others, special]),
        });

        yield* requireCovered(saved);
        yield* insertRates(saved, iso(now));
        yield* appendEvents([
          SpecialDateSaved.make({
            ...envelope,
            payload: {
              tableTypeId: saved.tableTypeId,
              version: saved.version,
              specialDateId: id,
              date: special.date,
              name: special.name,
              windows: special.windows,
              previous: Option.map(previous.value, (before) => ({
                date: before.date,
                name: before.name,
                windows: before.windows,
              })),
            },
          }),
        ]);

        yield* WideEvent.annotate({
          event_id: envelope.id,
          special_date_id: id,
          version: saved.version,
        });
        yield* Effect.logInfo("Special date saved");

        return saved;
      })
    );
  },
  Effect.scoped
);

/**
 * Remove Special date. Writes a new version without it and
 * `SpecialDateRemoved.v1` in one transaction. Older versions keep it, so
 * Sessions played on the date keep their price.
 */
export const removeSpecialDate = Effect.fn("VenueObject.removeSpecialDate")(
  function* (command: RemoveSpecialDate) {
    const sql = yield* SqlClient.SqlClient;

    yield* allowed(command, {
      correlation_id: command.correlationId,
      command: "RemoveSpecialDate",
      table_type_id: command.tableTypeId,
      special_date_id: command.specialDateId,
    });

    const now = yield* DateTime.now;
    const envelope = yield* envelopeOf(command, now);

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* requireTableType(command.tableTypeId);

        const current = yield* loadRatesOf(command.tableTypeId);

        const special = Option.flatMap(current, (rates) =>
          Option.fromNullishOr(
            rates.specialDates.find(
              (candidate) => candidate.id === command.specialDateId
            )
          )
        );

        if (Option.isNone(current) || Option.isNone(special)) {
          return yield* new RateRejected({ problem: "special-date-not-found" });
        }

        const saved = new TableTypeRates({
          tableTypeId: current.value.tableTypeId,
          weekly: current.value.weekly,
          version: current.value.version + 1,
          savedAt: now,
          specialDates: current.value.specialDates.filter(
            (candidate) => candidate.id !== command.specialDateId
          ),
        });

        yield* insertRates(saved, iso(now));
        yield* appendEvents([
          SpecialDateRemoved.make({
            ...envelope,
            payload: {
              tableTypeId: saved.tableTypeId,
              version: saved.version,
              specialDateId: command.specialDateId,
              date: special.value.date,
              name: special.value.name,
            },
          }),
        ]);

        yield* WideEvent.annotate({
          event_id: envelope.id,
          version: saved.version,
        });
        yield* Effect.logInfo("Special date removed");

        return saved;
      })
    );
  },
  Effect.scoped
);

/** Any refusal a Rate call can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | RateRejected | RateRulesNotCovered;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof RateRejected ||
  failure instanceof RateRulesNotCovered;

/**
 * What a Rate call answers across the VenueObject's RPC boundary: its value,
 * or why it was refused. `to` runs inside the VenueObject, where any other
 * failure is a bug or an outage and dies. `from` runs in the Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    RateRejected,
    RateRulesNotCovered,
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

export const RatesOutcome = outcomeOf(VenueRates);

export const SavedRatesOutcome = outcomeOf(TableTypeRates);
