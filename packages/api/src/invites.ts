import { InvitePreview, Membership } from "@qulo/domain";
import { Schema } from "effect";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { InviteInvalid, NotAllowed } from "./venues.ts";

/** An Invite link's token. Sent in a body, never a URL, so it stays out of logs. */
const InviteToken = Schema.Struct({ token: Schema.NonEmptyString });

/** For the signed-in person who opened an Invite link. */
export class InvitesApiGroup extends HttpApiGroup.make("invites")
  .add(
    // The pending Invite, and whether the signed-in User can accept it.
    HttpApiEndpoint.post("preview", "/preview", {
      payload: InviteToken,
      success: InvitePreview,
      error: InviteInvalid,
    })
  )
  .add(
    // Joins the Venue with the Invite's Role. The User's email must match.
    HttpApiEndpoint.post("accept", "/accept", {
      payload: InviteToken,
      success: Membership,
      error: [InviteInvalid, NotAllowed],
    })
  )
  .middleware(RequireAuth)
  .prefix("/api/invites") {}
