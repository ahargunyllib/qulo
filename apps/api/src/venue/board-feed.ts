import type { BoardTable } from "@qulo/api";
import { Board, boardClosed, BoardPushJson, estimateAt } from "@qulo/api";
import type {
  SessionId,
  SessionKind,
  SessionSegment,
  VenueSettings,
} from "@qulo/domain";
import {
  can,
  packageClockOf,
  packagePhaseAt,
  pricingSettingKeys,
  runningTableStatus,
  UserId,
  VenueId,
  viewBoard,
} from "@qulo/domain";
import { Context, DateTime, Effect, Option, Ref, Schema, Struct } from "effect";
import { SqlClient } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { actorOf } from "./actors.ts";
import { loadSessionDiscounts } from "./bill-rows.ts";
import type { BoardSnapshot } from "./board-cache.ts";
import { BoardCache, takePending } from "./board-cache.ts";
import {
  loadSettings,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
} from "./commands.ts";
import { loadOpenCounterSales } from "./counter-sale-rows.ts";
import { loadOrdersTotals } from "./order-rows.ts";
import { loadPackages } from "./package-rows.ts";
import { loadReservations } from "./reservation-commands.ts";
import {
  loadAwaitingPayment,
  loadRunningSegments,
  loadRunningSessions,
  loadTableTypesWithRates,
  loadVersionsOf,
  pricedSegments,
  versionKey,
} from "./session-rows.ts";
import { loadTables, loadTableTypes } from "./table-rows.ts";

/**
 * How many Sessions awaiting payment the Board lists, and how many open
 * Counter sales. One more of each is read, to tell whether there are more.
 * Until checkout (M3) pays them, they only grow, so the list stays a small,
 * fixed read.
 */
export const awaitingPaymentShown = 10;

/**
 * A running Package session's Package as the Board shows it, but for its
 * phase: when it runs out and warns, by the Venue's settings now. Neither
 * moves while the Session runs on, so the snapshot keeps them. None for an
 * Open session.
 */
const runningPackageOf = (
  kind: SessionKind,
  segments: readonly SessionSegment[],
  settings: Pick<VenueSettings, "packageOnMove" | "packageWarningMinutes">
) => {
  if (kind.kind === "open") {
    return Option.none();
  }

  return Option.map(
    packageClockOf(segments, kind.package, settings),
    (clock) => ({
      packageId: kind.packageId,
      packageName: kind.packageName,
      minutes: kind.package.minutes,
      runsOutAt: clock.runsOutAt,
      warnsAt: clock.warnsAt,
      endedAtMove: clock.endedAtMove,
    })
  );
};

/**
 * Reads what the Board is built from, in one transaction, so a Command can't
 * land halfway through. This is the only place the Board reads SQLite.
 */
const loadBoardSnapshot = Effect.fn("VenueObject.loadBoardSnapshot")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const settings = yield* loadSettings();
        const tableTypes = yield* loadTableTypes();
        const withRates = yield* loadTableTypesWithRates();
        const tables = yield* loadTables();
        const sessions = yield* loadRunningSessions();
        const segments = yield* loadRunningSegments();
        const versions = yield* loadVersionsOf(segments);
        const awaiting = yield* loadAwaitingPayment(awaitingPaymentShown + 1);
        const packages = yield* loadPackages();
        const reservations = yield* loadReservations();

        const counterSales = yield* loadOpenCounterSales(
          awaitingPaymentShown + 1
        );

        // Food and drinks of every running and listed Session, in one read.
        const ordersTotals = yield* loadOrdersTotals([
          ...sessions.keys(),
          ...awaiting.map((session) => session.sessionId),
        ]);

        const ordersTotalOf = (sessionId: SessionId) =>
          ordersTotals.get(sessionId) ?? 0;

        // The discount on each running Session's Bill, for its Bill so far.
        const discounts = yield* loadSessionDiscounts([...sessions.keys()]);

        const running = new Map(
          segments.flatMap((segment) =>
            segment.endedAt === null
              ? [[segment.tableId, segment] as const]
              : []
          )
        );

        const usedVersions = new Map(
          segments.map(
            (segment) =>
              [
                versionKey(segment.tableTypeId, segment.rateRulesVersion),
                segment,
              ] as const
          )
        );

        const snapshot: BoardSnapshot = {
          timeZone: settings.timeZone,
          tableTypes: tableTypes.map((type) => ({
            id: type.id,
            name: type.name,
            hasRateRules: withRates.has(type.id),
          })),
          tables: tables.map((table) => {
            const segment = running.get(table.id);

            const session =
              segment === undefined
                ? undefined
                : sessions.get(segment.sessionId);

            return {
              id: table.id,
              name: table.name,
              tableTypeId: table.tableTypeId,
              reservation: Option.fromNullishOr(reservations.get(table.id)),
              session: Option.fromUndefinedOr(session).pipe(
                Option.map((found) => {
                  const own = segments.filter(
                    (one) => one.sessionId === found.id
                  );

                  return {
                    sessionId: found.id,
                    kind: found.kind.kind,
                    // The effective start, after any Override.
                    startedAt: own[0]?.startedAt ?? found.startedAt,
                    timesOverridden: own.some((one) => one.overridden),
                    ordersTotal: ordersTotalOf(found.id),
                    discount: Option.fromUndefinedOr(discounts.get(found.id)),
                    pricedAs: found.kind,
                    segments: own.map((one) => ({
                      tableTypeId: one.tableTypeId,
                      rateRulesVersion: one.rateRulesVersion,
                      startedAt: one.startedAt,
                      endedAt: Option.fromNullishOr(one.endedAt),
                    })),
                    package: runningPackageOf(
                      found.kind,
                      pricedSegments(own, versions),
                      settings
                    ),
                  };
                })
              ),
            };
          }),
          packages,
          awaitingPayment: awaiting
            .slice(0, awaitingPaymentShown)
            .map((session) => ({
              ...session,
              ordersTotal: ordersTotalOf(session.sessionId),
            })),
          moreAwaitingPayment: awaiting.length > awaitingPaymentShown,
          counterSales: counterSales
            .slice(0, awaitingPaymentShown)
            .map((sale) => ({
              billId: sale.id,
              label: Option.fromNullishOr(sale.label),
              openedAt: sale.openedAt,
              billedOrders: sale.billedOrders,
              ordersTotal: sale.ordersTotal,
            })),
          moreCounterSales: counterSales.length > awaitingPaymentShown,
          pricing: Struct.pick(settings, pricingSettingKeys),
          rateRules: [...usedVersions].flatMap(([key, segment]) => {
            const rules = versions.get(key);

            // The foreign key keeps every Segment's version, so a miss is a bug.
            if (rules === undefined) {
              throw new Error(
                `No Rate rules version for Segment ${segment.id}`
              );
            }

            return [
              {
                tableTypeId: segment.tableTypeId,
                version: segment.rateRulesVersion,
                rules,
              },
            ];
          }),
        };

        return snapshot;
      })
    );
  }
);

/**
 * The Board at `now`: the snapshot, with every running Session priced by the
 * pricing engine at that moment, and each Package session's phase and Table
 * status (Time's up once its Package runs out). Pure, so a cached snapshot
 * gives a current Board without reading SQLite.
 */
export const boardAt = (snapshot: BoardSnapshot, now: DateTime.Utc): Board =>
  Board.make({
    ...snapshot,
    now,
    tables: snapshot.tables.map((table): BoardTable => {
      const session = Option.map(table.session, (running) => {
        const estimate = estimateAt(snapshot, running, now);

        return {
          ...running,
          minutes: estimate.minutes,
          estimate: estimate.amount,
          package: Option.map(running.package, (found) => ({
            ...found,
            phase: packagePhaseAt(found, now),
          })),
        };
      });

      return {
        ...table,
        status: Option.match(session, {
          onNone: () => "free" as const,
          onSome: (running) =>
            runningTableStatus(
              Option.map(running.package, (found) => found.phase)
            ),
        }),
        session,
      };
    }),
  });

/**
 * The Board now. From the VenueObject's memory when it holds a snapshot;
 * otherwise read from SQLite and kept until a Command changes the Board.
 * Hibernation drops the memory, so the first read after waking reads again.
 */
export const currentBoard = Effect.fn("VenueObject.currentBoard")(function* () {
  const cache = yield* BoardCache;
  const cached = yield* Ref.get(cache.snapshot);
  const now = yield* DateTime.now;

  if (Option.isSome(cached)) {
    return boardAt(cached.value, now);
  }

  const generation = yield* Ref.get(cache.generation);
  const snapshot = yield* loadBoardSnapshot();

  // Keep it only if no Command changed the Board while it was read.
  if ((yield* Ref.get(cache.generation)) === generation) {
    yield* Ref.set(cache.snapshot, Option.some(snapshot));
  }

  return boardAt(snapshot, now);
});

const encodePush = Schema.encodeEffect(BoardPushJson);

/** The whole Board now, as the text a Board WebSocket carries. */
const pushText = Effect.fn("VenueObject.boardPushText")(function* () {
  return yield* encodePush({ _tag: "Board", board: yield* currentBoard() });
}, Effect.orDie);

/** One tablet's WebSocket on the Board, whoever accepted it. */
export interface BoardWatcher {
  /** The Member who opened it. None for a socket with no readable User. */
  readonly userId: Option.Option<UserId>;
  /** Sends text. A socket that already closed is skipped, never a failure. */
  readonly send: (text: string) => Effect.Effect<void>;
  readonly close: (code: number, reason: string) => Effect.Effect<void>;
}

/**
 * The tablets watching this Venue's Board. On Cloudflare they are the
 * VenueObject's hibernatable WebSockets, which stay open while it sleeps.
 */
export class BoardWatchers extends Context.Service<
  BoardWatchers,
  { readonly all: Effect.Effect<readonly BoardWatcher[]> }
>()("api/venue/BoardWatchers") {}

/**
 * The header in which the Worker names the User who opens a Board socket,
 * after it checked their auth session and membership. The Worker always sets
 * it itself, and only the Worker can reach the VenueObject.
 */
export const boardWatcherHeader = "x-qulo-board-watcher";

/** A Member asks to watch the Board: checked when the socket connects. */
export class WatchBoard extends Schema.Class<WatchBoard>("WatchBoard")({
  venueId: VenueId,
  actorId: UserId,
}) {}

/**
 * Checks that the User may watch the Board, from the VenueObject's own
 * tables, and gives the first push: the whole Board. The VenueObject accepts
 * the socket only after this succeeds. A reconnecting tablet gets the whole
 * Board again this way, so it never shows a stale one.
 */
export const watchBoard = Effect.fn("VenueObject.watchBoard")(function* (
  request: WatchBoard
) {
  yield* WideEvent.annotate({
    venue_id: request.venueId,
    actor_id: request.actorId,
  });

  yield* requireVenue();

  const actor = yield* actorOf(request.actorId);

  yield* refuseUnless(can(actor, viewBoard, yield* loadVenueFacts()));

  return yield* pushText();
}, Effect.scoped);

/**
 * Pays what the last Command owes the tablets. The VenueObject runs it after
 * every call, once the Command's transaction has committed:
 *
 * - The Venue was deleted: every socket closes.
 * - Who may watch changed: each socket's Member is checked again, and a
 *   socket whose User may no longer see the Board closes (close, not
 *   downgrade). Today any Member may see it, so only removed Members'
 *   sockets close.
 * - The Board changed: it is built once, from SQLite, and the same text goes
 *   to every socket. With no socket open, nothing is read: the next read
 *   builds it.
 *
 * It never fails the Command that came before it.
 */
export const flushBoard = Effect.fn("VenueObject.flushBoard")(
  function* () {
    const pending = yield* takePending;

    if (!(pending.board || pending.watchers || pending.venueGone)) {
      return;
    }

    const watchers = yield* (yield* BoardWatchers).all;

    if (watchers.length === 0) {
      return;
    }

    if (pending.venueGone) {
      yield* Effect.forEach(watchers, (watcher) =>
        watcher.close(boardClosed.venueGone, "The Venue was deleted.")
      );

      return;
    }

    let staying = watchers;

    if (pending.watchers) {
      const facts = yield* loadVenueFacts();
      const kept: BoardWatcher[] = [];

      for (const watcher of watchers) {
        const allowed = Option.isSome(watcher.userId)
          ? can(yield* actorOf(watcher.userId.value), viewBoard, facts).allowed
          : false;

        if (allowed) {
          kept.push(watcher);
        } else {
          yield* watcher.close(
            boardClosed.notAllowed,
            "You can no longer see this Venue's Board."
          );
        }
      }

      staying = kept;
    }

    if (pending.board && staying.length > 0) {
      const text = yield* pushText();

      yield* Effect.forEach(staying, (watcher) => watcher.send(text));
      yield* Effect.logDebug("Board pushed").pipe(
        Effect.annotateLogs({ sockets: staying.length })
      );
    }
  },
  Effect.catchCause((cause) =>
    Effect.logError("Pushing the Board failed", cause)
  )
);
