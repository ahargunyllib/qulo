import type {
  BalanceOwedHistory,
  BalanceOwedView,
  BalancesOwed,
} from "@qulo/api";
import {
  Api,
  BalanceOwedChanged,
  BalanceOwedNotFound,
  BalanceOwedSettled,
  CollectionRefused,
  CurrentUser,
  VenueNotFound,
} from "@qulo/api";
import type { Action, UserId, VenueId } from "@qulo/domain";
import {
  actorOfMembership,
  can,
  collectBalanceOwedAction,
  collectionProblemText,
  CorrelationId,
  viewBoard,
  writeOffBalanceOwedAction,
} from "@qulo/domain";
import { Context, Effect, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as WideEvent from "../wide-event.ts";
import type { BalanceOwedRejected } from "./balance-owed-commands.ts";
import {
  CollectBalanceOwed,
  ListBalancesOwed,
  WriteOffBalanceOwed,
} from "./balance-owed-commands.ts";
import type { CommandRefused, VenueGone } from "./commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "./http.ts";
import * as Memberships from "./memberships.ts";

type Refusal = CommandRefused | VenueGone | BalanceOwedRejected;

/**
 * Reads the open Balances owed from a Venue's VenueObject, and sends it the
 * Commands that collect one or write off what is left. The Worker never
 * writes a Balance owed itself (ADR 0002).
 */
export class BalanceOwedCommands extends Context.Service<
  BalanceOwedCommands,
  {
    readonly listBalancesOwed: (
      request: ListBalancesOwed
    ) => Effect.Effect<BalancesOwed, Refusal>;
    readonly collectBalanceOwed: (
      command: CollectBalanceOwed
    ) => Effect.Effect<BalanceOwedView, Refusal>;
    readonly writeOffBalanceOwed: (
      command: WriteOffBalanceOwed
    ) => Effect.Effect<BalanceOwedView, Refusal>;
  }
>()("api/venue/BalanceOwedCommands") {}

/** Who recorded each part of a Balance owed's history. */
export const historyActors = (history: BalanceOwedHistory) => [
  ...history.collections.map((collection) => collection.collectedBy),
  ...Option.toArray(history.writeOff).map((written) => written.writtenOffBy),
];

/** A Balance owed's history with each actor's name, from `nameOf`. */
export const namedHistory = <History extends BalanceOwedHistory>(
  history: History,
  nameOf: (actorId: UserId) => Option.Option<string>
): History => ({
  ...history,
  collections: history.collections.map((collection) => ({
    ...collection,
    collectedByName: nameOf(collection.collectedBy),
  })),
  writeOff: Option.map(history.writeOff, (written) => ({
    ...written,
    writtenOffByName: nameOf(written.writtenOffBy),
  })),
});

/** A collection the VenueObject refused, as the API answers it. */
const collectionRejected = (refusal: BalanceOwedRejected) => {
  switch (refusal.problem) {
    case "balance-owed-not-found": {
      return Effect.fail(new BalanceOwedNotFound());
    }

    case "settled": {
      return Effect.fail(new BalanceOwedSettled());
    }

    case "changed": {
      return Effect.fail(new BalanceOwedChanged());
    }

    case "method-not-accepted":
    case "more-than-owed": {
      return Effect.fail(
        new CollectionRefused({
          problem: refusal.problem,
          message: collectionProblemText(refusal.problem),
        })
      );
    }

    default: {
      return refusal.problem satisfies never;
    }
  }
};

/** A Write-off the VenueObject refused, as `rejected` does. */
const writeOffRejected = (refusal: BalanceOwedRejected) => {
  switch (refusal.problem) {
    case "balance-owed-not-found": {
      return Effect.fail(new BalanceOwedNotFound());
    }

    case "settled": {
      return Effect.fail(new BalanceOwedSettled());
    }

    case "changed": {
      return Effect.fail(new BalanceOwedChanged());
    }

    // A Write-off records no Payment, so these are bugs.
    case "method-not-accepted":
    case "more-than-owed": {
      return Effect.die(refusal);
    }

    default: {
      return refusal.problem satisfies never;
    }
  }
};

const handlers = HttpApiBuilder.group(
  Api,
  "balancesOwed",
  Effect.fnUntraced(function* (group) {
    const commands = yield* BalanceOwedCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * The Venue and actor, if the User is its Member in D1 and `can()`
     * allows the action there. A non-Member gets the same 404 as a Venue
     * that doesn't exist. The VenueObject checks again from its own tables.
     */
    const allowed = Effect.fn("api.balancesOwed.allowed")(function* (
      venueId: VenueId,
      action: Action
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

    /** A new correlation id for a Command, in the logs. */
    const correlated = Effect.fn("api.balancesOwed.correlated")(function* () {
      const correlationId = CorrelationId.make(yield* random.uuidV4());

      yield* WideEvent.annotate({ correlation_id: correlationId });

      return correlationId;
    });

    /**
     * Names who closed each Bill, and who collected or wrote off each
     * Balance owed, from D1: their name, or their email without one. A
     * deleted account has neither.
     */
    const withNames = Effect.fn("api.balancesOwed.withNames")(function* (
      views: readonly BalanceOwedView[]
    ) {
      const actorIds = views.flatMap((view) => [
        view.recordedBy,
        ...historyActors(view),
      ]);

      if (actorIds.length === 0) {
        return views;
      }

      const people = yield* memberships.people([...new Set(actorIds)]);

      const nameOf = (actorId: UserId) =>
        Option.map(Option.fromUndefinedOr(people.get(actorId)), (person) =>
          Option.getOrElse(person.name, () => person.email)
        );

      return views.map((view) => ({
        ...namedHistory(view, nameOf),
        recordedByName: nameOf(view.recordedBy),
      }));
    });

    /** One Balance owed, with its names. */
    const oneWithNames = (view: BalanceOwedView) =>
      Effect.map(withNames([view]), (named) => named[0] ?? view);

    return group.handleAll({
      list: Effect.fn("api.balancesOwed.list")(function* ({ params }) {
        const who = yield* allowed(params.venueId, viewBoard);

        const open = yield* commands
          .listBalancesOwed(new ListBalancesOwed(who))
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              // Listing names no Balance owed, so this is a bug.
              BalanceOwedRejected: Effect.die,
            })
          );

        return { ...open, balancesOwed: yield* withNames(open.balancesOwed) };
      }, Effect.scoped),
      collect: Effect.fn("api.balancesOwed.collect")(function* ({
        params,
        payload,
      }) {
        const who = yield* allowed(params.venueId, collectBalanceOwedAction);

        return yield* commands
          .collectBalanceOwed(
            new CollectBalanceOwed({
              ...who,
              correlationId: yield* correlated(),
              balanceOwedId: params.balanceOwedId,
              left: payload.left,
              method: payload.method,
              amount: payload.amount,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              BalanceOwedRejected: collectionRejected,
            }),
            Effect.flatMap(oneWithNames)
          );
      }, Effect.scoped),
      writeOff: Effect.fn("api.balancesOwed.writeOff")(function* ({
        params,
        payload,
      }) {
        const who = yield* allowed(params.venueId, writeOffBalanceOwedAction);

        return yield* commands
          .writeOffBalanceOwed(
            new WriteOffBalanceOwed({
              ...who,
              correlationId: yield* correlated(),
              balanceOwedId: params.balanceOwedId,
              left: payload.left,
              reason: payload.reason,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              BalanceOwedRejected: writeOffRejected,
            }),
            Effect.flatMap(oneWithNames)
          );
      }, Effect.scoped),
    });
  })
);

/**
 * The `balancesOwed` endpoints. Needs BalanceOwedCommands, a SQL client on
 * D1 and SecureRandom.
 */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
