import type { D1Client } from "@effect/sql-d1";
import type { MemberInvited, VenueEvent } from "@qulo/domain";
import { DateTime, Duration, Effect, Option, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import type { Handler } from "../events/handler.ts";
import { HandlerFailed } from "../events/handler.ts";
import type { Mailer } from "../mail/mailer.ts";
import {
  inviteLink,
  inviteMessage,
  invitesPerDay,
} from "../venue/invite-mail.ts";
import type { InviteSeal } from "../venue/invite-seal.ts";
import * as WideEvent from "../wide-event.ts";

/**
 * Only `MemberInvited.v2` carries the sealed token. The Worker emailed the
 * link of every `MemberInvited.v1` itself, before #104.
 */
const wants: ReadonlySet<VenueEvent["type"]> = new Set(["MemberInvited.v2"]);

/**
 * The invite Events the `email` Handler takes from one message. Each costs
 * up to two D1 queries and a call to Resend, so 5 messages of a consumer
 * call stay inside the 50 D1 queries a Free invocation may make. The rest
 * wait for the message's next try, 30 seconds later.
 */
export const maxInvitesPerMessage = 2;

/**
 * How long after its claim an email may still be sent again. Resend keeps
 * an idempotency key for 24 hours, so a retry inside this window never
 * sends twice. A retry after it, such as a dead letter replayed the next
 * day, sends nothing: the inviter still has the link to copy.
 */
export const resendWithin = Duration.hours(23);

/** What D1 says about one invite email, in one read. */
const InviteState = Schema.Struct({
  /** Null when D1 has no live Venue: it was deleted, or not written yet. */
  demo: Schema.NullOr(Schema.Int),
  /** 1 once revoked or accepted. Null when D1 has no copy of it yet. */
  ended: Schema.NullOr(Schema.Int),
  /** The inviter's name, else email. Null for a deleted account. */
  inviter: Schema.NullOr(Schema.String),
  /** When an earlier try claimed this email. */
  claimedAt: Schema.NullOr(Schema.String),
  /** Invite emails claimed today, for every Venue. */
  claimedToday: Schema.Int,
});

/** Why the Handler sends nothing for an Invite, for its log line. */
type Skipped =
  | "venue-gone"
  | "demo"
  | "invite-ended"
  | "expired"
  | "no-sealed-token"
  | "not-set-up"
  | "limited"
  | "claim-too-old"
  | "token-unreadable";

/** Logs why nothing was sent, and writes nothing. */
const skip = (reason: Skipped) =>
  Effect.logInfo("Invite email not sent").pipe(
    Effect.annotateLogs({ invite_email: reason }),
    Effect.as([])
  );

const failed = (message: string) => new HandlerFailed({ message });

export interface EmailHandlerOptions {
  /** The web app's origin, which the link points to. */
  readonly appUrl: URL;
}

/**
 * The `email` Handler (#104): emails an Invite's link from
 * `MemberInvited.v2`, through the Mailer. It opens the sealed token with
 * `INVITE_TOKEN_KEY`, so the link is never stored in plain text.
 *
 * Email can't share a D1 batch with its `handled_events` row, so it is
 * claimed first, in `invite_emails`, and sent after with Resend's
 * idempotency key set from the Event's id:
 *
 * - A try that stops between the claim and the send, or between the send
 *   and the batch, leaves the claim. The next try sends again with the same
 *   key, and Resend sends it once.
 * - A try more than `resendWithin` after the claim sends nothing, because
 *   Resend may have forgotten the key. That errs on a missed email, which
 *   the inviter recovers by copying the link, over a second one.
 *
 * It sends nothing for a Demo venue, a deleted Venue, an Invite already
 * revoked, accepted or expired, without a sealed token or a Mailer, or past
 * the daily limit. It writes nothing for the batch: the consumer adds the
 * `handled_events` row.
 */
export const make = (
  d1: D1Client.D1Client,
  mailer: Mailer["Service"],
  seal: InviteSeal["Service"],
  options: EmailHandlerOptions
): Handler => {
  const stateOf = SqlSchema.findOne({
    Request: Schema.Struct({
      eventId: Schema.String,
      venueId: Schema.String,
      inviteId: Schema.String,
      actorId: Schema.String,
      today: Schema.String,
    }),
    Result: InviteState,
    execute: (request) => d1`
      SELECT
        (SELECT demo FROM venues
         WHERE id = ${request.venueId} AND deleted_at IS NULL) AS demo,
        (SELECT revoked_at IS NOT NULL OR accepted_at IS NOT NULL FROM invites
         WHERE venue_id = ${request.venueId} AND id = ${request.inviteId})
          AS ended,
        (SELECT COALESCE(name, email) FROM users
         WHERE id = ${request.actorId} AND deleted_at IS NULL) AS inviter,
        (SELECT claimed_at FROM invite_emails
         WHERE event_id = ${request.eventId}) AS claimed_at,
        (SELECT COUNT(*) FROM invite_emails
         WHERE claimed_at >= ${request.today}) AS claimed_today`,
  });

  const send = Effect.fn("EmailHandler.send")(function* (
    invited: MemberInvited
  ) {
    yield* WideEvent.annotate({
      event_id: invited.id,
      venue_id: invited.venueId,
      invite_id: invited.payload.inviteId,
    });

    const now = yield* DateTime.now;

    const state = yield* stateOf({
      eventId: invited.id,
      venueId: invited.venueId,
      inviteId: invited.payload.inviteId,
      actorId: invited.actorId,
      today: DateTime.formatIso(DateTime.startOf(now, "day")),
    }).pipe(Effect.mapError((error) => failed(error.message)));

    if (state.demo === null) {
      return yield* skip("venue-gone");
    }

    // Demo venues can't invite (`can()`), so this only guards a mistake.
    if (state.demo !== 0) {
      return yield* skip("demo");
    }

    if (state.ended === 1) {
      return yield* skip("invite-ended");
    }

    if (DateTime.isLessThanOrEqualTo(invited.payload.expiresAt, now)) {
      return yield* skip("expired");
    }

    if (Option.isNone(invited.payload.sealedToken)) {
      return yield* skip("no-sealed-token");
    }

    if (!mailer.configured) {
      return yield* skip("not-set-up");
    }

    const token = yield* seal.open(
      invited.payload.sealedToken.value,
      invited.venueId
    );

    // Sealed under another key, such as one changed since.
    if (Option.isNone(token)) {
      return yield* skip("token-unreadable");
    }

    if (state.claimedAt === null) {
      if (state.claimedToday >= invitesPerDay) {
        return yield* skip("limited");
      }

      yield* d1`INSERT INTO invite_emails (event_id, venue_id, claimed_at)
                VALUES (${invited.id}, ${invited.venueId},
                        ${DateTime.formatIso(now)})
                ON CONFLICT (event_id) DO NOTHING`.pipe(
        Effect.mapError((error) => failed(error.message))
      );
    } else if (
      DateTime.isLessThan(
        DateTime.addDuration(
          DateTime.makeUnsafe(state.claimedAt),
          resendWithin
        ),
        now
      )
    ) {
      return yield* skip("claim-too-old");
    }

    yield* mailer
      .send({
        to: invited.payload.email,
        idempotencyKey: `invite/${invited.id}`,
        ...inviteMessage({
          link: inviteLink(options.appUrl, token.value),
          venueName: invited.payload.venueName,
          roleName: invited.payload.roleName,
          inviter: state.inviter ?? `A Member of ${invited.payload.venueName}`,
        }),
      })
      .pipe(
        // Resend refused or is down: the queue tries again later.
        Effect.catchTag("MailNotSent", (failure) =>
          failure.notConfigured
            ? Effect.void
            : Effect.fail(failed("Resend didn't take the invite email"))
        )
      );

    yield* Effect.logInfo("Invite email sent");

    return [];
  }, Effect.scoped);

  return {
    name: "email",
    wants,
    maxEventsPerMessage: maxInvitesPerMessage,
    handle: (event) =>
      event.type === "MemberInvited.v2" ? send(event) : Effect.succeed([]),
  };
};
