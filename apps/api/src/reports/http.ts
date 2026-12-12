import { D1Client } from "@effect/sql-d1";
import { Api, CurrentUser, ReportRangeInvalid, VenueNotFound } from "@qulo/api";
import type { BusinessDay } from "@qulo/domain";
import {
  actorOfMembership,
  can,
  reportDays,
  reportRangeProblemText,
  viewReport,
} from "@qulo/domain";
import { Context, Effect, Layer, Option, Result } from "effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import type { CommandRefused, VenueGone } from "../venue/commands.ts";
import * as ExplainInvalidRequest from "../venue/explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "../venue/http.ts";
import * as Memberships from "../venue/memberships.ts";
import type { ReportDays } from "../venue/report-commands.ts";
import { ReadReportDays } from "../venue/report-commands.ts";
import * as WideEvent from "../wide-event.ts";
import { readReport } from "./read.ts";

/**
 * Asks a Venue's VenueObject which Business days a report covers, since
 * only it knows today from the Venue's settings. The report itself comes
 * from D1.
 */
export class ReportCommands extends Context.Service<
  ReportCommands,
  {
    readonly readReportDays: (
      request: ReadReportDays
    ) => Effect.Effect<ReportDays, CommandRefused | VenueGone>;
  }
>()("api/reports/ReportCommands") {}

/** The days asked for: `to` defaults to `from`, and `from` to `to`. None for today's. */
const askedDays = (query: {
  readonly from?: BusinessDay;
  readonly to?: BusinessDay;
}) => {
  const from = query.from ?? query.to;
  const to = query.to ?? query.from;

  return from === undefined || to === undefined
    ? Option.none()
    : Option.some({ from, to });
};

const handlers = HttpApiBuilder.group(
  Api,
  "reports",
  Effect.fnUntraced(function* (group) {
    const commands = yield* ReportCommands;
    const memberships = yield* Memberships.Memberships;
    const d1 = yield* D1Client.D1Client;

    return group.handle(
      "report",
      Effect.fn("api.reports.report")(function* ({ params, query }) {
        const { user } = yield* CurrentUser;

        yield* WideEvent.annotate({ venue_id: params.venueId });

        // The Venue id comes from the User's own membership in D1. A
        // non-Member gets the same 404 as a Venue that doesn't exist.
        const found = yield* memberships.find({
          userId: user.id,
          venueId: params.venueId,
        });

        if (Option.isNone(found)) {
          return yield* new VenueNotFound();
        }

        const venueId = found.value.venue.id;
        const actor = actorOfMembership(found.value);
        const facts = yield* memberships.venueFacts(venueId);

        // Any report needs one of the two Permissions. Which one depends on
        // today, which only the VenueObject knows, so this goes first.
        yield* allowedOrNotAllowed(
          can(actor, { _tag: "ViewReport", range: "today" }, facts)
        );

        const asked = askedDays(query);

        if (Option.isSome(asked)) {
          const checked = reportDays(asked.value);

          if (Result.isFailure(checked)) {
            return yield* new ReportRangeInvalid({
              problem: checked.failure,
              message: reportRangeProblemText(checked.failure),
            });
          }
        }

        const scope = yield* commands
          .readReportDays(
            new ReadReportDays({
              venueId,
              actorId: user.id,
              days: asked,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
            })
          );

        // `can()` again in the Worker, now that the days are known.
        yield* allowedOrNotAllowed(
          can(actor, viewReport(scope, scope.today), facts)
        );

        const days = reportDays(scope);

        // The VenueObject answers the days it was given, or today's alone.
        if (Result.isFailure(days)) {
          return yield* Effect.die(
            new Error(
              `The VenueObject answered unreadable days: ${days.failure}`
            )
          );
        }

        const read = yield* readReport(venueId, days.success).pipe(
          Effect.provideService(D1Client.D1Client, d1),
          Effect.orDie
        );

        return { ...scope, ...read };
      }, Effect.scoped)
    );
  })
);

/**
 * The `reports` endpoint. Needs ReportCommands and a SQL client on D1, as
 * both `SqlClient` and `D1Client`.
 */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
