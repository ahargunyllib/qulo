import type { VenueRates } from "@qulo/api";
import {
  Api,
  CurrentUser,
  RateRulesMissing,
  RateRulesNotCovered,
  SpecialDateNotFound,
  SpecialDateTaken,
  TableTypeNotFound,
  TooManySpecialDates,
  VenueNotFound,
} from "@qulo/api";
import type { TableTypeRates, VenueId } from "@qulo/domain";
import {
  actorOfMembership,
  can,
  CorrelationId,
  manageRates,
} from "@qulo/domain";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as WideEvent from "../wide-event.ts";
import type { CommandRefused, VenueGone } from "./commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "./http.ts";
import * as Memberships from "./memberships.ts";
import type {
  RateRejected,
  RateRulesNotCovered as NotCovered,
} from "./rate-commands.ts";
import {
  ListRates,
  RemoveSpecialDate,
  SaveRateRules,
  SaveSpecialDate,
} from "./rate-commands.ts";

type Refusal = CommandRefused | VenueGone | RateRejected | NotCovered;

/**
 * Sends Rate Commands to a Venue's VenueObject. The Worker never writes Rate
 * rules itself (ADR 0002).
 */
export class RateCommands extends Context.Service<
  RateCommands,
  {
    readonly listRates: (
      request: ListRates
    ) => Effect.Effect<VenueRates, Refusal>;
    readonly saveRateRules: (
      command: SaveRateRules
    ) => Effect.Effect<TableTypeRates, Refusal>;
    readonly saveSpecialDate: (
      command: SaveSpecialDate
    ) => Effect.Effect<TableTypeRates, Refusal>;
    readonly removeSpecialDate: (
      command: RemoveSpecialDate
    ) => Effect.Effect<TableTypeRates, Refusal>;
  }
>()("api/venue/RateCommands") {}

/** Why the VenueObject refused a Rate Command, as the API answers it. */
const apiErrorOf = (rejected: RateRejected) => {
  switch (rejected.problem) {
    case "table-type-not-found": {
      return new TableTypeNotFound();
    }

    case "rates-missing": {
      return new RateRulesMissing();
    }

    case "special-date-not-found": {
      return new SpecialDateNotFound();
    }

    case "special-date-taken": {
      return new SpecialDateTaken();
    }

    case "too-many-special-dates": {
      return new TooManySpecialDates();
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

  return (rejected: RateRejected) => {
    const error = apiErrorOf(rejected);

    return isExpected(error) ? Effect.fail(error) : Effect.die(rejected);
  };
};

/** The gaps and overlaps, as the API answers them: 422 naming each one. */
const notCovered = (refused: NotCovered) =>
  Effect.fail(new RateRulesNotCovered({ problems: refused.problems }));

const handlers = HttpApiBuilder.group(
  Api,
  "rates",
  Effect.fnUntraced(function* (group) {
    const commands = yield* RateCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * The Venue, if the User is its Member in D1 and `can()` lets them manage
     * Rate rules there. A non-Member gets the same 404 as a Venue that
     * doesn't exist. The VenueObject checks again from its own tables.
     */
    const managing = Effect.fn("api.rates.managing")(function* (
      venueId: VenueId
    ) {
      const { user } = yield* CurrentUser;
      const found = yield* memberships.find({ userId: user.id, venueId });

      yield* WideEvent.annotate({ venue_id: venueId });

      if (Option.isNone(found)) {
        return yield* new VenueNotFound();
      }

      const facts = yield* memberships.venueFacts(venueId);

      yield* allowedOrNotAllowed(
        can(actorOfMembership(found.value), manageRates, facts)
      );

      return { venueId: found.value.venue.id, actorId: user.id };
    });

    /** The Venue and actor, with a new correlation id for a Command. */
    const command = Effect.fn("api.rates.command")(function* (
      venueId: VenueId
    ) {
      const who = yield* managing(venueId);
      const correlationId = CorrelationId.make(yield* random.uuidV4());

      yield* WideEvent.annotate({ correlation_id: correlationId });

      return { ...who, correlationId };
    });

    return group.handleAll({
      list: Effect.fn("api.rates.list")(function* ({ params }) {
        const who = yield* managing(params.venueId);

        return yield* commands.listRates(new ListRates(who)).pipe(
          Effect.catchTags({
            CommandRefused: notAllowed,
            VenueGone: venueGone,
            // Listing refuses nothing else.
            RateRejected: Effect.die,
            RateRulesNotCovered: Effect.die,
          })
        );
      }, Effect.scoped),
      saveRateRules: Effect.fn("api.rates.saveRateRules")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .saveRateRules(
            new SaveRateRules({
              ...(yield* command(params.venueId)),
              tableTypeId: params.tableTypeId,
              weekly: payload.weekly,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              RateRejected: rejectedAs(TableTypeNotFound),
              RateRulesNotCovered: notCovered,
            })
          );
      }, Effect.scoped),
      addSpecialDate: Effect.fn("api.rates.addSpecialDate")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .saveSpecialDate(
            new SaveSpecialDate({
              ...(yield* command(params.venueId)),
              tableTypeId: params.tableTypeId,
              specialDateId: Option.none(),
              ...payload,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              RateRejected: rejectedAs(
                Schema.Union([
                  TableTypeNotFound,
                  RateRulesMissing,
                  SpecialDateTaken,
                  TooManySpecialDates,
                ])
              ),
              RateRulesNotCovered: notCovered,
            })
          );
      }, Effect.scoped),
      editSpecialDate: Effect.fn("api.rates.editSpecialDate")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .saveSpecialDate(
            new SaveSpecialDate({
              ...(yield* command(params.venueId)),
              tableTypeId: params.tableTypeId,
              specialDateId: Option.some(params.specialDateId),
              ...payload,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              RateRejected: rejectedAs(
                Schema.Union([
                  TableTypeNotFound,
                  SpecialDateNotFound,
                  SpecialDateTaken,
                ])
              ),
              RateRulesNotCovered: notCovered,
            })
          );
      }, Effect.scoped),
      removeSpecialDate: Effect.fn("api.rates.removeSpecialDate")(function* ({
        params,
      }) {
        return yield* commands
          .removeSpecialDate(
            new RemoveSpecialDate({
              ...(yield* command(params.venueId)),
              tableTypeId: params.tableTypeId,
              specialDateId: params.specialDateId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              RateRejected: rejectedAs(
                Schema.Union([TableTypeNotFound, SpecialDateNotFound])
              ),
              // Removing a Special date leaves the week as it was.
              RateRulesNotCovered: Effect.die,
            })
          );
      }, Effect.scoped),
    });
  })
);

/** The `rates` endpoints. Needs RateCommands, a SQL client on D1 and SecureRandom. */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
