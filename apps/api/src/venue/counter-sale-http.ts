import type { CancelledCounterSale, StartedCounterSale } from "@qulo/api";
import {
  Api,
  CounterSaleHasOrders,
  CounterSaleNotFound,
  CurrentUser,
  VenueNotFound,
} from "@qulo/api";
import type { Action, VenueId } from "@qulo/domain";
import {
  actorOfMembership,
  can,
  cancelCounterSale,
  CorrelationId,
  startCounterSale,
} from "@qulo/domain";
import { Context, Effect, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as WideEvent from "../wide-event.ts";
import type { CommandRefused, VenueGone } from "./commands.ts";
import type { CounterSaleRejected } from "./counter-sale-commands.ts";
import {
  CancelCounterSale,
  StartCounterSale,
} from "./counter-sale-commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "./http.ts";
import * as Memberships from "./memberships.ts";

type Refusal = CommandRefused | VenueGone | CounterSaleRejected;

/**
 * Sends Counter sale Commands to a Venue's VenueObject. The Worker never
 * writes a Bill itself (ADR 0002).
 */
export class CounterSaleCommands extends Context.Service<
  CounterSaleCommands,
  {
    readonly startCounterSale: (
      command: StartCounterSale
    ) => Effect.Effect<StartedCounterSale, Refusal>;
    readonly cancelCounterSale: (
      command: CancelCounterSale
    ) => Effect.Effect<CancelledCounterSale, Refusal>;
  }
>()("api/venue/CounterSaleCommands") {}

/** Why the VenueObject refused a Counter sale call, as the API answers it. */
const rejected = (refusal: CounterSaleRejected) => {
  switch (refusal.problem) {
    case "counter-sale-not-found": {
      return Effect.fail(new CounterSaleNotFound());
    }

    case "counter-sale-has-orders": {
      return Effect.fail(new CounterSaleHasOrders());
    }

    default: {
      return refusal.problem satisfies never;
    }
  }
};

const handlers = HttpApiBuilder.group(
  Api,
  "counterSales",
  Effect.fnUntraced(function* (group) {
    const commands = yield* CounterSaleCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * The Venue, actor and a new correlation id, if the User is its Member in
     * D1 and `can()` allows the action there. A non-Member gets the same 404
     * as a Venue that doesn't exist. The VenueObject checks again from its
     * own tables, with the Bill.
     */
    const command = Effect.fn("api.counterSales.command")(function* (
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

      const correlationId = CorrelationId.make(yield* random.uuidV4());

      yield* WideEvent.annotate({ correlation_id: correlationId });

      return {
        venueId: found.value.venue.id,
        actorId: user.id,
        correlationId,
      };
    });

    return group.handleAll({
      startCounterSale: Effect.fn("api.counterSales.startCounterSale")(
        function* ({ params, payload }) {
          return yield* commands
            .startCounterSale(
              new StartCounterSale({
                ...(yield* command(params.venueId, startCounterSale)),
                label: payload.label,
              })
            )
            .pipe(
              Effect.catchTags({
                CommandRefused: notAllowed,
                VenueGone: venueGone,
                // Starting has nothing to find, so this is a bug.
                CounterSaleRejected: Effect.die,
              })
            );
        },
        Effect.scoped
      ),
      cancelCounterSale: Effect.fn("api.counterSales.cancelCounterSale")(
        function* ({ params }) {
          // The Worker can't see the Bill, so it checks only the Permission
          // here. The VenueObject checks it again with the Bill.
          return yield* commands
            .cancelCounterSale(
              new CancelCounterSale({
                ...(yield* command(params.venueId, cancelCounterSale(false))),
                billId: params.billId,
              })
            )
            .pipe(
              Effect.catchTags({
                CommandRefused: notAllowed,
                VenueGone: venueGone,
                CounterSaleRejected: rejected,
              })
            );
        },
        Effect.scoped
      ),
    });
  })
);

/**
 * The `counterSales` endpoints. Needs CounterSaleCommands, a SQL client on
 * D1 and SecureRandom.
 */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
