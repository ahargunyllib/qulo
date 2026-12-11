import type { Board, StartedSession, StoppedSession } from "@qulo/api";
import {
  Api,
  CurrentUser,
  NoRateRules,
  PackageNotForTableType,
  PackageNotFound,
  SessionNotFound,
  SessionNotRunning,
  TableAlreadyPlaying,
  TableNotFound,
  VenueNotFound,
} from "@qulo/api";
import type { VenueId } from "@qulo/domain";
import {
  actorOfMembership,
  can,
  CorrelationId,
  startSession,
  stopSession,
  viewBoard,
} from "@qulo/domain";
import { Context, Effect, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import type { CommandRefused, VenueGone } from "./commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "./http.ts";
import * as Memberships from "./memberships.ts";
import type {
  NoRateRulesYet,
  PackageForOtherTableType,
  SessionRejected,
} from "./session-commands.ts";
import { ReadBoard, StartSession, StopSession } from "./session-commands.ts";

type Refusal =
  | CommandRefused
  | VenueGone
  | SessionRejected
  | NoRateRulesYet
  | PackageForOtherTableType;

/**
 * Sends Board reads and Session Commands to a Venue's VenueObject. The
 * Worker never writes Sessions itself (ADR 0002).
 */
export class SessionCommands extends Context.Service<
  SessionCommands,
  {
    readonly readBoard: (request: ReadBoard) => Effect.Effect<Board, Refusal>;
    readonly startSession: (
      command: StartSession
    ) => Effect.Effect<StartedSession, Refusal>;
    readonly stopSession: (
      command: StopSession
    ) => Effect.Effect<StoppedSession, Refusal>;
  }
>()("api/venue/SessionCommands") {}

/** Why the VenueObject refused to start a Session, as the API answers it. */
const startRefused = (rejected: SessionRejected) => {
  switch (rejected.problem) {
    case "table-not-found": {
      return Effect.fail(new TableNotFound());
    }

    case "table-in-play": {
      return Effect.fail(new TableAlreadyPlaying());
    }

    case "package-not-found": {
      return Effect.fail(new PackageNotFound());
    }

    // Starting never meets a Session's problems, so these are bugs.
    case "session-not-found":
    case "session-not-running": {
      return Effect.die(rejected);
    }

    default: {
      return rejected.problem satisfies never;
    }
  }
};

/** Why the VenueObject refused to stop a Session, as the API answers it. */
const stopRefused = (rejected: SessionRejected) => {
  switch (rejected.problem) {
    case "session-not-found": {
      return Effect.fail(new SessionNotFound());
    }

    case "session-not-running": {
      return Effect.fail(new SessionNotRunning());
    }

    // Stopping never meets a Table's or a Package's problems, so these are bugs.
    case "table-not-found":
    case "table-in-play":
    case "package-not-found": {
      return Effect.die(rejected);
    }

    default: {
      return rejected.problem satisfies never;
    }
  }
};

const handlers = HttpApiBuilder.group(
  Api,
  "board",
  Effect.fnUntraced(function* (group) {
    const commands = yield* SessionCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * The Venue, if the User is its Member in D1 and `can()` allows the
     * action there. A non-Member gets the same 404 as a Venue that doesn't
     * exist. The VenueObject checks again from its own tables.
     */
    const member = Effect.fn("api.board.member")(function* (
      venueId: VenueId,
      action: typeof viewBoard | typeof startSession | typeof stopSession
    ) {
      const { user } = yield* CurrentUser;
      const found = yield* memberships.find({ userId: user.id, venueId });

      yield* Effect.annotateLogsScoped({ venue_id: venueId });

      if (Option.isNone(found)) {
        return yield* new VenueNotFound();
      }

      const facts = yield* memberships.venueFacts(venueId);

      yield* allowedOrNotAllowed(
        can(actorOfMembership(found.value), action, facts)
      );

      return { venueId: found.value.venue.id, actorId: user.id };
    });

    /** The Venue and actor, with a new correlation id for a Command. */
    const command = Effect.fn("api.board.command")(function* (
      venueId: VenueId,
      action: typeof startSession | typeof stopSession
    ) {
      const who = yield* member(venueId, action);
      const correlationId = CorrelationId.make(yield* random.uuidV4());

      yield* Effect.annotateLogsScoped({ correlation_id: correlationId });

      return { ...who, correlationId };
    });

    return group.handleAll({
      board: Effect.fn("api.board.board")(function* ({ params }) {
        const who = yield* member(params.venueId, viewBoard);

        return yield* commands.readBoard(new ReadBoard(who)).pipe(
          Effect.catchTags({
            CommandRefused: notAllowed,
            VenueGone: venueGone,
            // Reading refuses nothing else.
            SessionRejected: Effect.die,
            NoRateRulesYet: Effect.die,
            PackageForOtherTableType: Effect.die,
          })
        );
      }, Effect.scoped),
      startSession: Effect.fn("api.board.startSession")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .startSession(
            new StartSession({
              ...(yield* command(params.venueId, startSession)),
              tableId: payload.tableId,
              packageId: payload.packageId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              SessionRejected: startRefused,
              NoRateRulesYet: (missing) =>
                Effect.fail(
                  new NoRateRules({ tableTypeName: missing.tableTypeName })
                ),
              PackageForOtherTableType: (other) =>
                Effect.fail(
                  new PackageNotForTableType({
                    tableTypeName: other.tableTypeName,
                  })
                ),
            })
          );
      }, Effect.scoped),
      stopSession: Effect.fn("api.board.stopSession")(function* ({ params }) {
        return yield* commands
          .stopSession(
            new StopSession({
              ...(yield* command(params.venueId, stopSession)),
              sessionId: params.sessionId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              SessionRejected: stopRefused,
              // Stopping never needs Rate rules: each Segment kept its version.
              NoRateRulesYet: Effect.die,
              PackageForOtherTableType: Effect.die,
            })
          );
      }, Effect.scoped),
    });
  })
);

/** The `board` endpoints. Needs SessionCommands, a SQL client on D1 and SecureRandom. */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
