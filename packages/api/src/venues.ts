import {
  Membership,
  VenueId,
  VenueNameInput,
  VenueSettings,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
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

/** The answers to setup: the name and every Venue setting known so far (ADR 0008). */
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
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
