import type { BillOrders } from "@qulo/api";
import {
  Api,
  CounterSaleNotFound,
  CurrentUser,
  MenuItemNotFound,
  MenuItemSoldOut,
  OrderAlreadyVoided,
  OrderNotFound,
  SessionNotFound,
  VenueNotFound,
} from "@qulo/api";
import type { Action, VenueId } from "@qulo/domain";
import {
  actorOfMembership,
  addOrder,
  can,
  CorrelationId,
  viewBoard,
  voidOrder,
} from "@qulo/domain";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as WideEvent from "../wide-event.ts";
import type { CommandRefused, VenueGone } from "./commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "./http.ts";
import * as Memberships from "./memberships.ts";
import type { OrderRejected } from "./order-commands.ts";
import {
  AddCounterSaleOrder,
  AddOrder,
  ReadCounterSaleOrders,
  ReadSessionOrders,
  VoidOrder,
} from "./order-commands.ts";

type Refusal = CommandRefused | VenueGone | OrderRejected;

/**
 * Sends Order Commands to a Venue's VenueObject. The Worker never writes
 * Bills or Orders itself (ADR 0002).
 */
export class OrderCommands extends Context.Service<
  OrderCommands,
  {
    readonly readSessionOrders: (
      request: ReadSessionOrders
    ) => Effect.Effect<BillOrders, Refusal>;
    readonly addOrder: (
      command: AddOrder
    ) => Effect.Effect<BillOrders, Refusal>;
    readonly voidOrder: (
      command: VoidOrder
    ) => Effect.Effect<BillOrders, Refusal>;
    readonly readCounterSaleOrders: (
      request: ReadCounterSaleOrders
    ) => Effect.Effect<BillOrders, Refusal>;
    readonly addCounterSaleOrder: (
      command: AddCounterSaleOrder
    ) => Effect.Effect<BillOrders, Refusal>;
  }
>()("api/venue/OrderCommands") {}

/** Why the VenueObject refused an Order call, as the API answers it. */
const apiErrorOf = (rejected: OrderRejected) => {
  switch (rejected.problem) {
    case "session-not-found": {
      return new SessionNotFound();
    }

    case "counter-sale-not-found": {
      return new CounterSaleNotFound();
    }

    case "menu-item-not-found": {
      return new MenuItemNotFound();
    }

    case "menu-item-sold-out": {
      return new MenuItemSoldOut();
    }

    case "order-not-found": {
      return new OrderNotFound();
    }

    case "order-voided": {
      return new OrderAlreadyVoided();
    }

    default: {
      return rejected.problem satisfies never;
    }
  }
};

/**
 * Answers a refusal with its API error, if it is one of `errors`, the ones
 * the endpoint can meet. Any other refusal there is a bug.
 */
const rejectedAs = <S extends Schema.Top>(errors: S) => {
  const isExpected = Schema.is(errors);

  return (rejected: OrderRejected) => {
    const error = apiErrorOf(rejected);

    return isExpected(error) ? Effect.fail(error) : Effect.die(rejected);
  };
};

const handlers = HttpApiBuilder.group(
  Api,
  "orders",
  Effect.fnUntraced(function* (group) {
    const commands = yield* OrderCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * The Venue, if the User is its Member in D1 and `can()` allows the
     * action there. A non-Member gets the same 404 as a Venue that doesn't
     * exist. The VenueObject checks again from its own tables.
     */
    const allowedTo = Effect.fn("api.orders.allowedTo")(function* (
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

    /** The Venue and actor, with a new correlation id for a Command. */
    const command = Effect.fn("api.orders.command")(function* (
      venueId: VenueId,
      action: Action
    ) {
      const who = yield* allowedTo(venueId, action);
      const correlationId = CorrelationId.make(yield* random.uuidV4());

      yield* WideEvent.annotate({ correlation_id: correlationId });

      return { ...who, correlationId };
    });

    return group.handleAll({
      sessionOrders: Effect.fn("api.orders.sessionOrders")(function* ({
        params,
      }) {
        const who = yield* allowedTo(params.venueId, viewBoard);

        return yield* commands
          .readSessionOrders(
            new ReadSessionOrders({ ...who, sessionId: params.sessionId })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              OrderRejected: rejectedAs(SessionNotFound),
            })
          );
      }, Effect.scoped),
      addOrder: Effect.fn("api.orders.addOrder")(function* ({
        params,
        payload,
      }) {
        // The Worker can't see the Bill, so it checks only the Permission
        // here. The VenueObject checks it again with the Session's Bill.
        return yield* commands
          .addOrder(
            new AddOrder({
              ...(yield* command(params.venueId, addOrder(false))),
              sessionId: params.sessionId,
              menuItemId: payload.menuItemId,
              quantity: payload.quantity,
              note: payload.note,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              OrderRejected: rejectedAs(
                Schema.Union([
                  SessionNotFound,
                  MenuItemNotFound,
                  MenuItemSoldOut,
                ])
              ),
            })
          );
      }, Effect.scoped),
      counterSaleOrders: Effect.fn("api.orders.counterSaleOrders")(function* ({
        params,
      }) {
        const who = yield* allowedTo(params.venueId, viewBoard);

        return yield* commands
          .readCounterSaleOrders(
            new ReadCounterSaleOrders({ ...who, billId: params.billId })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              OrderRejected: rejectedAs(CounterSaleNotFound),
            })
          );
      }, Effect.scoped),
      addCounterSaleOrder: Effect.fn("api.orders.addCounterSaleOrder")(
        function* ({ params, payload }) {
          // As for a Session: the VenueObject checks the Bill.
          return yield* commands
            .addCounterSaleOrder(
              new AddCounterSaleOrder({
                ...(yield* command(params.venueId, addOrder(false))),
                billId: params.billId,
                menuItemId: payload.menuItemId,
                quantity: payload.quantity,
                note: payload.note,
              })
            )
            .pipe(
              Effect.catchTags({
                CommandRefused: notAllowed,
                VenueGone: venueGone,
                OrderRejected: rejectedAs(
                  Schema.Union([
                    CounterSaleNotFound,
                    MenuItemNotFound,
                    MenuItemSoldOut,
                  ])
                ),
              })
            );
        },
        Effect.scoped
      ),
      voidOrder: Effect.fn("api.orders.voidOrder")(function* ({
        params,
        payload,
      }) {
        // As for adding: the VenueObject checks the Bill.
        return yield* commands
          .voidOrder(
            new VoidOrder({
              ...(yield* command(params.venueId, voidOrder(false))),
              orderId: params.orderId,
              reason: payload.reason,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              OrderRejected: rejectedAs(
                Schema.Union([OrderNotFound, OrderAlreadyVoided])
              ),
            })
          );
      }, Effect.scoped),
    });
  })
);

/** The `orders` endpoints. Needs OrderCommands, a SQL client on D1 and SecureRandom. */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
