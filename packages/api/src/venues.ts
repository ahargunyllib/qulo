import {
  Membership,
  Permission,
  VenueId,
  VenueNameInput,
  VenueSettings,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi, HttpApiMiddleware } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";

/**
 * The Venue doesn't exist, or the signed-in User isn't its Member. Both get
 * the same answer, so nobody can learn which Venues exist.
 */
export class VenueNotFound extends Schema.TaggedError<VenueNotFound>()(
  "VenueNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/** The User already owns a Venue. One account has one Venue (docs/product.md). */
export class AlreadyOwnsAVenue extends Schema.TaggedError<AlreadyOwnsAVenue>()(
  "AlreadyOwnsAVenue",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * `can()` refused the Member: their Role doesn't hold the Permission, or
 * another rule says no. `reason` is the Denial's reason, such as
 * `missing-permission`, and `permission` the one it needed, if any.
 */
export class NotAllowed extends Schema.TaggedError<NotAllowed>()(
  "NotAllowed",
  {
    reason: Schema.String,
    permission: Schema.OptionFromNullOr(Permission),
  },
  { httpApiStatus: HttpStatus.fromLiteral("Forbidden") }
) {}

/** One value a request can't take: where it is, and why. */
export const RequestIssue = Schema.Struct({
  /** The keys from the body down to the value, such as `["settings", "tax"]`. */
  path: Schema.Array(Schema.String),
  message: Schema.String,
});

/** The request body has values the endpoint can't take. Lists every one. */
export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()(
  "InvalidRequest",
  { issues: Schema.Array(RequestIssue) },
  { httpApiStatus: HttpStatus.fromLiteral("BadRequest") }
) {}

/**
 * Answers a body that doesn't decode with `InvalidRequest` and each problem,
 * instead of an empty 400.
 */
export class ExplainInvalidRequest extends HttpApiMiddleware.Service<ExplainInvalidRequest>()(
  "api/venues/ExplainInvalidRequest",
  { error: InvalidRequest }
) {}

/** The answers to setup: the name and every Venue setting (ADR 0008). */
export const SetupAnswers = Schema.Struct({
  name: VenueNameInput,
  settings: VenueSettings,
});

export type SetupAnswers = typeof SetupAnswers.Type;

export class VenuesApiGroup extends HttpApiGroup.make("venues")
  .add(
    // Creates a Venue. The signed-in User becomes its Owner.
    HttpApiEndpoint.post("create", "/", {
      payload: SetupAnswers,
      success: Membership,
      error: AlreadyOwnsAVenue,
    })
  )
  .add(
    // Every Venue the signed-in User is a Member of, oldest first.
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(Membership),
    })
  )
  .add(
    HttpApiEndpoint.get("get", "/:venueId", {
      params: { venueId: VenueId },
      success: Membership,
      error: VenueNotFound,
    })
  )
  .add(
    // The Venue's settings, for a Member who can change them.
    HttpApiEndpoint.get("getSettings", "/:venueId/settings", {
      params: { venueId: VenueId },
      success: VenueSettings,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Change Venue settings: send every setting, and the changed ones are saved.
    HttpApiEndpoint.put("changeSettings", "/:venueId/settings", {
      params: { venueId: VenueId },
      payload: VenueSettings,
      success: VenueSettings,
      error: [VenueNotFound, NotAllowed],
    })
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
