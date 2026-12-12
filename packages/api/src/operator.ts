import { Timestamp, UserId, VenueId } from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApiMiddleware } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import type { CurrentUser } from "./auth.ts";
import { authSessionCookie } from "./auth.ts";

/**
 * The operator pages don't exist for this request: it isn't from a signed-in
 * Operator. Signed out, signed in as anyone else, or with no Operators set,
 * the answer is the same 404, so the pages stay hidden (ADR 0011).
 */
export class OperatorNotFound extends Schema.TaggedError<OperatorNotFound>()(
  "OperatorNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/**
 * Lets only an Operator through: a signed-in User whose id is in
 * `OPERATOR_USER_IDS`. A platform check, not a Venue Permission, so it sits
 * outside `can()` (ADR 0011). Provides the Operator as `CurrentUser`.
 */
export class RequireOperator extends HttpApiMiddleware.Service<
  RequireOperator,
  { provides: CurrentUser; requires: never }
>()("api/operator/RequireOperator", {
  requiredForClient: true,
  security: { authSessionCookie },
  error: OperatorNotFound,
}) {}

/**
 * A failed queue message's key: the SHA-256 of its body, as hex. The same
 * body gets the same key on every try and in the dead-letter queue.
 */
export const DeadLetterId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}$/u)
).pipe(Schema.brand("DeadLetterId"));

export type DeadLetterId = typeof DeadLetterId.Type;

/**
 * A queue message that failed every try and reached `qulo-events-dlq`, as
 * the operator page lists it. The body stays in D1; the page shows what it
 * holds.
 */
export const DeadLetter = Schema.Struct({
  id: DeadLetterId,
  /** The Venue whose Events it carries. None when the body doesn't decode. */
  venueId: Schema.OptionFromNullOr(VenueId),
  /** How many Events it carries. 0 when the body doesn't decode. */
  events: Schema.Int,
  /** The Event types it carries, each once, in the order they first appear. */
  eventTypes: Schema.Array(Schema.String),
  firstEventId: Schema.OptionFromNullOr(Schema.String),
  lastEventId: Schema.OptionFromNullOr(Schema.String),
  /** The tries the consumer recorded. None when it recorded no failure. */
  attempts: Schema.OptionFromNullOr(Schema.Int),
  firstFailedAt: Timestamp,
  lastFailedAt: Timestamp,
  /** The last failure the consumer recorded. None when it recorded none. */
  error: Schema.OptionFromNullOr(Schema.String),
  /** When the dead-letter queue's consumer stored it. */
  deadAt: Timestamp,
  replayedAt: Schema.OptionFromNullOr(Timestamp),
  replayedBy: Schema.OptionFromNullOr(UserId),
});

export type DeadLetter = typeof DeadLetter.Type;

export const DeadLetters = Schema.Struct({
  /** The newest first. */
  letters: Schema.Array(DeadLetter),
  /** Whether older ones were left out. */
  more: Schema.Boolean,
});

export type DeadLetters = typeof DeadLetters.Type;

export class DeadLetterNotFound extends Schema.TaggedError<DeadLetterNotFound>()(
  "DeadLetterNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/** It was replayed already and hasn't come back to the dead-letter queue. */
export class DeadLetterReplayed extends Schema.TaggedError<DeadLetterReplayed>()(
  "DeadLetterReplayed",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/** The queue didn't take the message. Nothing changed: try again. */
export class ReplayFailed extends Schema.TaggedError<ReplayFailed>()(
  "ReplayFailed",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("ServiceUnavailable") }
) {}

/** The hidden operator pages. Everyone but an Operator gets 404. */
export class OperatorApiGroup extends HttpApiGroup.make("operator")
  .add(
    // The dead letters, newest first.
    HttpApiEndpoint.get("deadLetters", "/dead-letters", {
      success: DeadLetters,
    })
  )
  .add(
    // Sends the message to `qulo-events` again and marks it replayed.
    // Answers the dead letter as it is now. The id is any string, so a
    // request that isn't an Operator's gets 404 before anything checks it.
    HttpApiEndpoint.post("replay", "/dead-letters/:id/replay", {
      params: { id: Schema.String },
      success: DeadLetter,
      error: [DeadLetterNotFound, DeadLetterReplayed, ReplayFailed],
    })
  )
  .middleware(RequireOperator)
  .prefix("/api/operator") {}
