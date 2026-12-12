import { DateTime, Option, Schema } from "effect";

import { PackageId, PackageName } from "./package.ts";
import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import { computeBill } from "./pricing/bill.ts";
import type {
  MinimumChargeLine,
  PackageLine,
  TableTimeLine,
} from "./pricing/bill.ts";
import { Rupiah } from "./pricing/money.ts";
import { PackageTerms, packageRunsOutAt } from "./pricing/package.ts";
import type { RateRules, TableTypeId } from "./pricing/rate-rules.ts";
import type { PricingSettings } from "./pricing/settings.ts";
import { toEpochMinute } from "./pricing/time-pieces.ts";
import { TableName } from "./table.ts";
import { Timestamp } from "./user.ts";
import type { VenueSettings } from "./venue-settings.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

/** One stretch of play by one group, from start to stop. */
export const SessionId = Schema.String.pipe(Schema.brand("SessionId"));

export type SessionId = typeof SessionId.Type;

/** The part of a Session played on one Table. */
export const SegmentId = Schema.String.pipe(Schema.brand("SegmentId"));

export type SegmentId = typeof SegmentId.Type;

/**
 * What a Session is priced as: an Open session, or a Package session with
 * the terms it copied from its Package when it started, so editing or
 * archiving the Package later never changes it.
 */
export const SessionKind = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("open") }),
  Schema.Struct({
    kind: Schema.Literal("package"),
    packageId: PackageId,
    packageName: PackageName,
    package: PackageTerms,
  }),
]);

export type SessionKind = typeof SessionKind.Type;

/** A Segment as pricing reads it: the last one may still be running. */
export interface SessionSegment {
  readonly tableTypeId: TableTypeId;
  readonly startedAt: DateTime.Utc;
  readonly endedAt: Option.Option<DateTime.Utc>;
  /** The version of its Table type's Rate rules in force when it started. */
  readonly rateRules: RateRules;
}

/** The Lines of a Bill that price play: Package, table time and Minimum charge. */
export type TableTimePart = TableTimeLine | PackageLine | MinimumChargeLine;

/** What a Session's play costs, before Orders, discount, service and tax. */
export interface TableTime {
  readonly lines: readonly TableTimePart[];
  /** Whole rupiah: every Line's amount added up. */
  readonly amount: number;
  /** Minutes played, whole minutes (P1). */
  readonly minutes: number;
  /** Minutes billed by the Rate rules, after the Session's rounding. */
  readonly billedMinutes: number;
}

const isTableTimePart = (line: {
  readonly kind: string;
}): line is TableTimePart =>
  line.kind === "table-time" ||
  line.kind === "package" ||
  line.kind === "minimum-charge";

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

/**
 * Prices a Session's table time with the pricing engine. Each Segment is
 * priced by the Rate rules it carries, so a rate change after it started
 * never changes it. A Segment still running counts until `until`, which
 * makes the Board's estimate; once every Segment has ended, it is the price.
 * The settings are the Venue's pricing settings, as they are when priced.
 */
export const priceTableTime = (input: {
  readonly settings: PricingSettings;
  readonly kind: SessionKind;
  readonly segments: readonly SessionSegment[];
  readonly until: DateTime.Utc;
}): TableTime => {
  const bill = computeBill({
    settings: input.settings,
    tableTimeSettings: Option.none(),
    rateRules: new Map(),
    session: input.kind,
    segments: input.segments.map((segment) => ({
      tableTypeId: segment.tableTypeId,
      startedAt: segment.startedAt,
      endedAt: Option.getOrElse(segment.endedAt, () => input.until),
      rateRules: segment.rateRules,
    })),
    orders: [],
    discount: Option.none(),
  });

  const lines = bill.lines.filter(isTableTimePart);
  const timeLines = lines.filter((line) => line.kind === "table-time");

  const packageMinutes = sum(
    lines.map((line) => (line.kind === "package" ? line.minutes : 0))
  );

  return {
    lines,
    amount: bill.tableTime,
    minutes: packageMinutes + sum(timeLines.map((line) => line.minutes)),
    billedMinutes: sum(timeLines.map((line) => line.billedMinutes)),
  };
};

/** A stretch of a Line at one hourly rate, as the Bill shows it. */
export const PricedPieceView = Schema.Struct({
  startedAt: Timestamp,
  endedAt: Timestamp,
  minutes: Schema.Int,
  billedMinutes: Schema.Int,
  hourlyRate: Rupiah,
  amount: Rupiah,
});

/**
 * One Line of table time as the Board shows it when a Session stops. Only
 * table time has pieces. A Package Line counts the minutes it covered, and a
 * Minimum charge Line has neither. A table time Line prices one Segment, and
 * `tableName` names its Table once the caller knows it.
 */
export const TableTimeLineView = Schema.Struct({
  kind: Schema.Literals(["table-time", "package", "minimum-charge"]),
  label: Schema.String,
  tableName: Schema.OptionFromNullOr(TableName),
  amount: Rupiah,
  minutes: Schema.Int,
  billedMinutes: Schema.Int,
  pieces: Schema.Array(PricedPieceView),
});

export type TableTimeLineView = typeof TableTimeLineView.Type;

/** A table time Line in the shape the API sends. */
export const lineView = (line: TableTimePart): TableTimeLineView => {
  switch (line.kind) {
    case "table-time": {
      return {
        kind: line.kind,
        label: line.label,
        tableName: Option.none(),
        amount: line.amount,
        minutes: line.minutes,
        billedMinutes: line.billedMinutes,
        pieces: line.pieces,
      };
    }

    case "package": {
      return {
        kind: line.kind,
        label: line.label,
        tableName: Option.none(),
        amount: line.amount,
        minutes: line.minutes,
        billedMinutes: line.minutes,
        pieces: [],
      };
    }

    case "minimum-charge": {
      return {
        kind: line.kind,
        label: line.label,
        tableName: Option.none(),
        amount: line.amount,
        minutes: 0,
        billedMinutes: 0,
        pieces: [],
      };
    }

    default: {
      return line satisfies never;
    }
  }
};

/**
 * A Table's status on the Board, derived from its Segments and never stored:
 * Free, Playing while a Session's Segment runs on it, or Time's up once a
 * Package session's Package has run out. The Reserved flag sits beside it, on
 * a Free, Playing or Time's up Table.
 */
export const TableStatus = Schema.Literals(["free", "playing", "times-up"]);

export type TableStatus = typeof TableStatus.Type;

/**
 * How far a Package session's Package has run: counting down, in the warning
 * before time is up, or Time's up with overtime running. Qulo never stops a
 * Session by itself: a person decides.
 */
export const PackagePhase = Schema.Literals([
  "counting",
  "warning",
  "times-up",
]);

export type PackagePhase = typeof PackagePhase.Type;

/** When a running Package session's Package runs out, and when the Board warns. */
export interface PackageClock {
  readonly runsOutAt: DateTime.Utc;
  /** None when the Venue warns 0 minutes before, which is no warning. */
  readonly warnsAt: Option.Option<DateTime.Utc>;
  /**
   * Whether the Package ran out at a move to another Table type, by the
   * "the Package ends" answer, before its minutes ran out (P6).
   */
  readonly endedAtMove: boolean;
}

/**
 * Whether the Package ends at a move to another Table type, at `runsOutAt`:
 * with `ends-at-move`, the first Segment on another Table type starts in the
 * minute it runs out.
 */
const endsAtMove = (
  segments: readonly SessionSegment[],
  packageOnMove: VenueSettings["packageOnMove"],
  runsOutAt: DateTime.Utc
) => {
  if (packageOnMove !== "ends-at-move") {
    return false;
  }

  const ordered = segments.toSorted(
    (a, b) => toEpochMinute(a.startedAt) - toEpochMinute(b.startedAt)
  );

  const firstType = ordered[0]?.tableTypeId;
  const moved = ordered.find((segment) => segment.tableTypeId !== firstType);

  return (
    moved !== undefined &&
    toEpochMinute(moved.startedAt) === toEpochMinute(runsOutAt)
  );
};

/**
 * The clock of a running Package session, from its Segments, the terms it
 * copied and the Venue's settings: the Package runs out by `packageRunsOutAt`,
 * and the Board warns `packageWarningMinutes` before. None when the Package
 * can no longer run out, because every Segment has ended.
 */
export const packageClockOf = (
  segments: readonly SessionSegment[],
  terms: Pick<PackageTerms, "minutes">,
  settings: Pick<VenueSettings, "packageOnMove" | "packageWarningMinutes">
): Option.Option<PackageClock> =>
  Option.map(
    packageRunsOutAt(segments, terms, settings.packageOnMove),
    (runsOutAt) => ({
      runsOutAt,
      endedAtMove: endsAtMove(segments, settings.packageOnMove, runsOutAt),
      warnsAt:
        settings.packageWarningMinutes === 0
          ? Option.none()
          : Option.some(
              DateTime.subtract(runsOutAt, {
                minutes: settings.packageWarningMinutes,
              })
            ),
    })
  );

/**
 * The Package's phase at `now`, by the server clock: Time's up from the
 * minute it runs out, the warning from `warnsAt`, and counting before.
 */
export const packagePhaseAt = (
  clock: Pick<PackageClock, "runsOutAt" | "warnsAt">,
  now: DateTime.Utc
): PackagePhase => {
  if (DateTime.isGreaterThanOrEqualTo(now, clock.runsOutAt)) {
    return "times-up";
  }

  return Option.exists(clock.warnsAt, (warnsAt) =>
    DateTime.isGreaterThanOrEqualTo(now, warnsAt)
  )
    ? "warning"
    : "counting";
};

/**
 * A Table's status with a running Session: Time's up once its Package has
 * run out, else Playing. An Open session has no Package, so it is Playing.
 */
export const runningTableStatus = (
  phase: Option.Option<PackagePhase>
): TableStatus => (Option.contains(phase, "times-up") ? "times-up" : "playing");

/** The `can()` action for seeing the Board. */
export const viewBoard: ActionOf<"ViewBoard"> = { _tag: "ViewBoard" };

/** The `can()` action for starting a Session on a Free Table. */
export const startSession: ActionOf<"StartSession"> = { _tag: "StartSession" };

/** The `can()` action for moving a running Session to another Table. */
export const moveSession: ActionOf<"MoveSession"> = { _tag: "MoveSession" };

/** The `can()` action for stopping a running Session. */
export const stopSession: ActionOf<"StopSession"> = { _tag: "StopSession" };

/**
 * Whether a Membership may start Sessions. The web app uses it only to choose
 * what to show. The VenueObject checks again.
 */
export const canStartSessions = (membership: Membership) =>
  can(actorOfMembership(membership), startSession, { demo: false }).allowed;

/** Whether a Membership may move Sessions, as `canStartSessions` does. */
export const canMoveSessions = (membership: Membership) =>
  can(actorOfMembership(membership), moveSession, { demo: false }).allowed;

/** Whether a Membership may stop Sessions, as `canStartSessions` does. */
export const canStopSessions = (membership: Membership) =>
  can(actorOfMembership(membership), stopSession, { demo: false }).allowed;
