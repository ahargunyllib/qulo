import {
  AccountEmailMismatch,
  AccountNotDeleted,
  Api,
  CurrentUser,
  NotAllowed,
} from "@qulo/api";
import type { Membership, UserId } from "@qulo/domain";
import { can, CorrelationId } from "@qulo/domain";
import { Effect, Layer, Option } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { clearAuthSessionCookie } from "../auth/http/cookies.ts";
import type { CommandRefused } from "../venue/commands.ts";
import { allowedOrNotAllowed, VenueCommands } from "../venue/http.ts";
import { LeaveVenue } from "../venue/member-commands.ts";
import * as Memberships from "../venue/memberships.ts";
import * as WideEvent from "../wide-event.ts";
import * as Accounts from "./accounts.ts";

/**
 * The most Venues one request leaves. Each is one call to a VenueObject, a
 * subrequest, and a little CPU to encode and decode, so this keeps a request
 * far inside the Free plan's limits. A User in more Venues tries again, and
 * each try leaves the next ones.
 */
const venuesPerRequest = 20;

/** How many VenueObjects one request calls at the same time. */
const concurrency = 5;

/**
 * What leaving one Venue came to. `owner`: the VenueObject says the User is
 * its Owner, though D1 didn't yet. `failed`: the VenueObject couldn't be
 * reached, or answered something leaving never does.
 */
type Left = "left" | "owner" | "failed";

/**
 * A refusal to leave. A User who is no longer a Member has already left,
 * which is what account deletion wants.
 */
const refusedToLeave = (refused: CommandRefused): Left => {
  if (refused.reason === "not-a-member") {
    return "left";
  }

  return refused.reason === "owner-is-fixed" ? "owner" : "failed";
};

const ownsAVenue = new NotAllowed({
  reason: "owns-a-venue",
  permission: Option.none(),
});

const handlers = HttpApiBuilder.group(
  Api,
  "account",
  Effect.fnUntraced(function* (group) {
    const commands = yield* VenueCommands;
    const memberships = yield* Memberships.Memberships;
    const accounts = yield* Accounts.Accounts;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * Leave Venue, through the Venue's VenueObject, with the User as actor.
     * It writes `MemberRemoved.v1` and the D1 row, as leaving by hand does.
     * A Venue already left or deleted counts as left, so a retry finishes.
     */
    const leave = (input: {
      readonly userId: UserId;
      readonly correlationId: CorrelationId;
      readonly membership: Membership;
    }) =>
      commands
        .leaveVenue(
          new LeaveVenue({
            venueId: input.membership.venue.id,
            actorId: input.userId,
            correlationId: input.correlationId,
          })
        )
        .pipe(
          Effect.as<Left>("left"),
          Effect.catchTags({
            CommandRefused: (refused) =>
              Effect.succeed(refusedToLeave(refused)),
            VenueGone: () => Effect.succeed<Left>("left"),
            MemberRejected: () => Effect.succeed<Left>("left"),
          }),
          Effect.catchCause((cause) =>
            Effect.logWarning("Couldn't leave a Venue", cause).pipe(
              Effect.annotateLogs({ venue_id: input.membership.venue.id }),
              Effect.as<Left>("failed")
            )
          )
        );

    return group.handleAll({
      delete: Effect.fn("api.account.delete")(function* ({ payload }) {
        const { user } = yield* CurrentUser;

        // One account owns one Venue, and a Venue always has an Owner.
        yield* allowedOrNotAllowed(
          can(
            { role: "user" },
            {
              _tag: "DeleteAccount",
              ownsAVenue: yield* memberships.ownsAVenue(user.id),
            },
            { demo: false }
          )
        );

        if (payload.email.trim().toLowerCase() !== user.email) {
          yield* new AccountEmailMismatch();
        }

        const correlationId = CorrelationId.make(yield* random.uuidV4());
        const venues = yield* memberships.list(user.id);

        yield* WideEvent.annotate({
          correlation_id: correlationId,
          venues: venues.length,
        });

        const outcomes = yield* Effect.forEach(
          venues.slice(0, venuesPerRequest),
          (membership) => leave({ userId: user.id, correlationId, membership }),
          { concurrency }
        );

        if (outcomes.includes("owner")) {
          yield* ownsAVenue;
        }

        const left = outcomes.filter((outcome) => outcome === "left").length;

        // Every Venue first, so the account is never gone while it is still a
        // Member somewhere. Nothing about the account is deleted yet.
        if (left < venues.length) {
          yield* Effect.logWarning("The account isn't deleted yet");

          yield* new AccountNotDeleted({
            remaining: venues.length - left,
          });
        }

        yield* accounts.erase(user);
        yield* clearAuthSessionCookie;
        yield* Effect.logInfo("Account deleted");
      }, Effect.scoped),
    });
  })
);

/**
 * The `account` endpoints. Needs VenueCommands, a SQL client and a D1 client
 * on D1, and SecureRandom.
 */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provide(Accounts.layer)
);
