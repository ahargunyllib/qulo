import {
  Api,
  DemoUnavailable,
  HumanCheckFailed,
  TooManyDemoRequests,
} from "@qulo/api";
import {
  businessDayOf,
  CorrelationId,
  demoLifetime,
  demoSettings,
  demoVenuesPerDay,
  UserId,
  VenueId,
} from "@qulo/domain";
import { DateTime, Effect } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { Guard } from "../abuse/guard.ts";
import { AuthSessions } from "../auth/auth-sessions.ts";
import { setAuthSessionCookie } from "../auth/http/cookies.ts";
import { CreateDemoVenue } from "../venue/demo-commands.ts";
import { VenueCommands } from "../venue/http.ts";
import * as WideEvent from "../wide-event.ts";
import { Visitors } from "./visitors.ts";

/**
 * "Try the demo" (#114). Checks the abuse guard and the daily cap, makes a
 * temporary User, has a new VenueObject create the Demo venue from seed
 * data, writes its past sales, and signs the visitor in until it is
 * deleted. No sign-up.
 */
export const layer = HttpApiBuilder.group(
  Api,
  "demo",
  Effect.fnUntraced(function* (handlers) {
    const guard = yield* Guard;
    const visitors = yield* Visitors;
    const commands = yield* VenueCommands;
    const authSessions = yield* AuthSessions;
    const random = yield* SecureRandom.SecureRandom;

    return handlers.handleAll({
      create: Effect.fn("api.demo.create")(
        function* ({ payload, request }) {
          yield* guard.check({
            action: "create-demo-venue",
            turnstileToken: payload.turnstileToken,
            headers: request.headers,
          });

          const now = yield* DateTime.now;

          if ((yield* visitors.active(now)) >= demoVenuesPerDay) {
            yield* Effect.logWarning("The daily cap on Demo venues is reached");

            return yield* new DemoUnavailable();
          }

          const userId = UserId.make(yield* random.uuidV7());
          const venueId = VenueId.make(yield* random.uuidV7());
          const correlationId = CorrelationId.make(yield* random.uuidV4());
          const expiresAt = DateTime.addDuration(now, demoLifetime);

          yield* WideEvent.annotate({
            user_id: userId,
            venue_id: venueId,
            correlation_id: correlationId,
          });

          const user = yield* visitors.add({ id: userId, now, expiresAt });

          const seeded = yield* commands.createDemoVenue(
            new CreateDemoVenue({
              venueId,
              actorId: userId,
              correlationId,
              expiresAt,
            })
          );

          // The Board works without its past, so a failed write only leaves
          // the reports without history.
          yield* visitors
            .writeHistory({
              venueId,
              today: businessDayOf(now, {
                timeZone: demoSettings.timeZone,
                cutoff: demoSettings.businessDayCutoff,
              }),
              seeded,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logError("Writing a Demo venue's history failed", cause)
              )
            );

          yield* setAuthSessionCookie(
            yield* authSessions.start(user, { endsAt: expiresAt })
          );

          return { venueId };
        },
        Effect.scoped,
        (effect) =>
          effect.pipe(
            Effect.catchTags({
              RequestLimited: () => new TooManyDemoRequests(),
              HumanCheckRejected: () => new HumanCheckFailed(),
            })
          )
      ),
    });
  })
);
