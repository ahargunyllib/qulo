import type {
  Board,
  BoardTable,
  RunningPackage,
  RunningSession,
} from "@qulo/api";
import type { VenueEvent } from "@qulo/domain";
import { Context, Effect, Layer, Match, Option, Ref } from "effect";

/**
 * What an Event means for the tablets watching the Board:
 *
 * - `board`: the Board changed, so the VenueObject builds it again and
 *   pushes it to every tablet.
 * - `watchers`: who may watch changed (a Member removed, or a Role
 *   changed), so the VenueObject checks every socket's Member again and
 *   closes the sockets of those who may no longer see the Board.
 * - `venue-gone`: the Venue was deleted, so every socket closes.
 * - `none`: the Board and its watchers stay as they were.
 *
 * This is the one hook for "a Command changed the Board". A Command never
 * calls it: `appendEvents` classifies every Event it writes. The match is
 * exhaustive, so a new Event doesn't compile until its author says what it
 * does to the Board.
 */
export const boardEffectOf = Match.type<VenueEvent>().pipe(
  Match.discriminatorsExhaustive("type")({
    "VenueCreated.v1": () => "none" as const,
    "VenueCreated.v2": () => "none" as const,
    "DemoVenueCreated.v1": () => "none" as const,
    // The time zone and the pricing settings are on the Board.
    "VenueSettingsChanged.v1": () => "board" as const,
    "MemberInvited.v1": () => "none" as const,
    "MemberInvited.v2": () => "none" as const,
    "InviteRevoked.v1": () => "none" as const,
    // A new Member connects on their own.
    "MemberJoined.v1": () => "none" as const,
    "RoleSaved.v1": () => "watchers" as const,
    "RoleDeleted.v1": () => "watchers" as const,
    "MemberRoleChanged.v1": () => "watchers" as const,
    "MemberRemoved.v1": () => "watchers" as const,
    "OwnerHandedOver.v1": () => "watchers" as const,
    "VenueDeleted.v1": () => "venue-gone" as const,
    "TableTypeSaved.v1": () => "board" as const,
    "TableTypeArchived.v1": () => "board" as const,
    "TableSaved.v1": () => "board" as const,
    "TableArchived.v1": () => "board" as const,
    "TablesReordered.v1": () => "board" as const,
    // The start picker lists the active Packages.
    "PackageSaved.v1": () => "board" as const,
    "PackageArchived.v1": () => "board" as const,
    // The Board doesn't show the Menu yet.
    "MenuCategorySaved.v1": () => "none" as const,
    "MenuCategoryArchived.v1": () => "none" as const,
    "MenuCategoriesReordered.v1": () => "none" as const,
    "MenuItemSaved.v1": () => "none" as const,
    "MenuItemArchived.v1": () => "none" as const,
    "MenuItemsReordered.v1": () => "none" as const,
    "MenuItemAvailabilityChanged.v1": () => "none" as const,
    // Whether a Table type has Rate rules is on the Board.
    "RateRulesChanged.v1": () => "board" as const,
    // A running Segment keeps its Rate rules version, so a Special date
    // changes no estimate. Pushing keeps every tablet on one version anyway.
    "SpecialDateSaved.v1": () => "board" as const,
    "SpecialDateRemoved.v1": () => "board" as const,
    "SessionStarted.v1": () => "board" as const,
    "SessionStopped.v1": () => "board" as const,
    "SessionMoved.v1": () => "board" as const,
    "TableReserved.v1": () => "board" as const,
    "TableReservationCleared.v1": () => "board" as const,
    // The effective times move a running Session's clock, estimate and
    // Package, and a stopped one's table time.
    "SessionTimesOverridden.v1": () => "board" as const,
    // The card and the "Awaiting payment" row show food and drinks.
    "OrderAdded.v1": () => "board" as const,
    "OrderVoided.v1": () => "board" as const,
    // The "Awaiting payment" list shows the open Counter sales.
    "CounterSaleStarted.v1": () => "board" as const,
    "CounterSaleCancelled.v1": () => "board" as const,
    // A Playing Table's card shows the Bill so far, after the discount.
    "DiscountApplied.v1": () => "board" as const,
    "DiscountRemoved.v1": () => "board" as const,
    // The card and the "Awaiting payment" row show food and drinks at the
    // prices in force.
    "OrderOverridden.v1": () => "board" as const,
    // Only a stopped Session's Lines change, and the "Awaiting payment" row
    // shows its table time as priced.
    "LineOverridden.v1": () => "none" as const,
    // A paid Session or Counter sale leaves "Awaiting payment".
    "BillPaid.v1": () => "board" as const,
    "BillPaid.v2": () => "board" as const,
    // A Balance owed is on a paid Bill, which the Board no longer shows.
    "BalanceOwedCollected.v1": () => "none" as const,
    "BalanceOwedWrittenOff.v1": () => "none" as const,
    // A Correction is on a paid Bill, which the Board no longer shows.
    "BillCorrected.v1": () => "none" as const,
  })
);

/**
 * What the Board is built from, read from SQLite in one transaction. It
 * holds no `now`: the VenueObject prices the running Sessions, and finds
 * each Package's phase and Time's up, from it at the moment it sends the
 * Board, so a cached snapshot never goes stale by itself. Only a Command does that, through `boardEffectOf`.
 */
export interface BoardSnapshot extends Omit<Board, "now" | "tables"> {
  readonly tables: readonly (Omit<BoardTable, "session" | "status"> & {
    readonly session: Option.Option<
      Omit<RunningSession, "minutes" | "estimate" | "package"> & {
        readonly package: Option.Option<Omit<RunningPackage, "phase">>;
      }
    >;
  })[];
}

/** What the VenueObject still owes the tablets after the current Command. */
export interface Pending {
  readonly board: boolean;
  readonly watchers: boolean;
  readonly venueGone: boolean;
}

const nothingPending: Pending = {
  board: false,
  watchers: false,
  venueGone: false,
};

/**
 * The Board in the VenueObject's memory, and what it still owes the tablets.
 * One per object instance: hibernation or eviction drops it, and the first
 * read after waking builds the Board again from SQLite.
 */
export class BoardCache extends Context.Service<
  BoardCache,
  {
    /** The Board's snapshot, until a Command changes the Board. */
    readonly snapshot: Ref.Ref<Option.Option<BoardSnapshot>>;
    /**
     * Counts the Commands that changed the Board. A snapshot read while one
     * ran is used once but not kept, since it may predate the change.
     */
    readonly generation: Ref.Ref<number>;
    readonly pending: Ref.Ref<Pending>;
  }
>()("api/venue/BoardCache") {
  static readonly layer = Layer.effect(
    BoardCache,
    Effect.gen(function* () {
      return {
        snapshot: yield* Ref.make(Option.none<BoardSnapshot>()),
        generation: yield* Ref.make(0),
        pending: yield* Ref.make(nothingPending),
      };
    })
  );
}

/**
 * Notes what written Events do to the Board. `appendEvents` calls it inside
 * the Command's transaction. It only drops the snapshot and marks what is
 * owed: the VenueObject pays it after the Command, from committed state, with
 * `flushBoard`. A Command that rolls back after this costs one needless push
 * of an unchanged Board, never a wrong one.
 */
export const noteEvents = Effect.fn("VenueObject.noteBoardEvents")(function* (
  events: readonly VenueEvent[]
) {
  const cache = yield* BoardCache;
  const effects = new Set(events.map(boardEffectOf));

  if (effects.has("board")) {
    yield* Ref.update(cache.generation, (generation) => generation + 1);
    yield* Ref.set(cache.snapshot, Option.none());
  }

  yield* Ref.update(cache.pending, (pending) => ({
    board: pending.board || effects.has("board"),
    watchers: pending.watchers || effects.has("watchers"),
    venueGone: pending.venueGone || effects.has("venue-gone"),
  }));
});

/** Takes what is owed, leaving nothing pending. */
export const takePending = Effect.gen(function* () {
  const cache = yield* BoardCache;

  return yield* Ref.getAndSet(cache.pending, nothingPending);
});
