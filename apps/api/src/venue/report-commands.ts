import {
  BusinessDay,
  businessDayOf,
  can,
  CorrectionReportDay,
  UserId,
  VenueId,
  viewReport,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";

import * as WideEvent from "../wide-event.ts";
import { actorOf } from "./actors.ts";
import {
  CommandRefused,
  loadSettings,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueGone,
} from "./commands.ts";

/**
 * Ask which Business days a report covers, for a Member who may read it.
 * `days` are the ones asked for, as `reportDays` checked them, or today's
 * alone without them.
 */
export class ReadReportDays extends Schema.Class<ReadReportDays>(
  "ReadReportDays"
)({
  venueId: VenueId,
  actorId: UserId,
  days: Schema.OptionFromNullOr(
    Schema.Struct({ from: BusinessDay, to: BusinessDay })
  ),
}) {}

/**
 * The Business days a report covers, today's by the Venue's time zone and
 * cutoff now, and the "Corrections count toward" Venue setting now.
 */
export const ReportDays = Schema.Struct({
  today: BusinessDay,
  from: BusinessDay,
  to: BusinessDay,
  correctionsCountToward: CorrectionReportDay,
});

export type ReportDays = typeof ReportDays.Type;

/**
 * The Business days a report covers. Only the VenueObject knows today, from
 * its settings, so the Worker asks it before it reads the report from D1.
 * `can()` checks `view-today-report` for today's alone and
 * `view-all-reports` for any other day or range, from the VenueObject's own
 * tables. It reads no report: those live in D1.
 */
export const readReportDays = Effect.fn("VenueObject.readReportDays")(
  function* (request: ReadReportDays) {
    yield* WideEvent.annotate({
      venue_id: request.venueId,
      actor_id: request.actorId,
    });

    const actor = yield* actorOf(request.actorId);
    const settings = yield* loadSettings();

    const today = businessDayOf(yield* DateTime.now, {
      timeZone: settings.timeZone,
      cutoff: settings.businessDayCutoff,
    });

    const days = Option.getOrElse(request.days, () => ({
      from: today,
      to: today,
    }));

    yield* refuseUnless(
      can(actor, viewReport(days, today), yield* loadVenueFacts())
    );

    return ReportDays.make({
      today,
      ...days,
      correctionsCountToward: settings.correctionsCountToward,
    });
  },
  Effect.scoped
);

type Refusal = CommandRefused | VenueGone;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused || failure instanceof VenueGone;

/**
 * What a report call answers across the VenueObject's RPC boundary: its
 * value, or why it was refused. `to` runs inside the VenueObject, where any
 * other failure is a bug or an outage and dies. `from` runs in the Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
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

export const ReportDaysOutcome = outcomeOf(ReportDays);
