import { authSessionCookie } from "@qulo/api";
import type { UserId } from "@qulo/domain";
import { actorOfMembership, can, VenueId, viewBoard } from "@qulo/domain";
import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { AuthSessions } from "../auth/auth-sessions.ts";
import * as WideEvent from "../wide-event.ts";
import * as Memberships from "./memberships.ts";

/**
 * Opens a Board WebSocket in a Venue's VenueObject, for a User the Worker has
 * checked. On Cloudflare it forwards the request to the object's `fetch`,
 * naming the User in a header the Worker always sets itself.
 */
export class BoardSockets extends Context.Service<
  BoardSockets,
  {
    readonly open: (
      who: { readonly venueId: VenueId; readonly userId: UserId },
      request: HttpServerRequest.HttpServerRequest
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
  }
>()("api/venue/BoardSockets") {}

const refused = (status: number, text: string) =>
  HttpServerResponse.text(text, { status });

const decodeParams = HttpRouter.schemaPathParams(
  Schema.Struct({ venueId: VenueId })
);

/**
 * Whether the request comes from a page on this app. A browser always sends
 * `Origin` on a WebSocket handshake, and the auth session cookie would go
 * with a handshake from another site's page too, so it must match.
 */
const sameOrigin = (request: HttpServerRequest.HttpServerRequest) => {
  const { origin, host } = request.headers;

  if (origin === undefined || host === undefined) {
    return false;
  }

  return URL.canParse(origin) && new URL(origin).host === host;
};

/**
 * The live Board: a WebSocket that the VenueObject pushes the whole Board to
 * after every Command that changes it. Only a signed-in Member of the Venue
 * connects: the Worker checks the auth session cookie and the membership in
 * D1, and the VenueObject checks the membership again from its own tables.
 * A refusal is a plain HTTP answer, before any socket opens.
 */
const openBoardSocket = (services: {
  readonly authSessions: AuthSessions["Service"];
  readonly memberships: Memberships.Memberships["Service"];
  readonly sockets: BoardSockets["Service"];
}) =>
  Effect.gen(function* () {
    const { authSessions, memberships, sockets } = services;
    const request = yield* HttpServerRequest.HttpServerRequest;

    if (request.headers.upgrade?.toLowerCase() !== "websocket") {
      return refused(426, "Expected a WebSocket.");
    }

    if (!sameOrigin(request)) {
      return refused(403, "Not allowed.");
    }

    const params = yield* decodeParams.pipe(Effect.option);

    if (Option.isNone(params)) {
      return refused(404, "Not found.");
    }

    const { venueId } = params.value;

    yield* WideEvent.annotate({ venue_id: venueId });

    const token = request.cookies[authSessionCookie.key];

    const found =
      token === undefined || token === ""
        ? Option.none()
        : yield* authSessions.verify(Redacted.make(token));

    if (Option.isNone(found)) {
      return refused(401, "Sign in first.");
    }

    const userId = found.value.user.id;

    yield* WideEvent.annotate({ user_id: userId });

    const membership = yield* memberships.find({ userId, venueId });

    // A non-Member gets the same answer as a Venue that doesn't exist.
    if (Option.isNone(membership)) {
      return refused(404, "Not found.");
    }

    const decision = can(
      actorOfMembership(membership.value),
      viewBoard,
      yield* memberships.venueFacts(venueId)
    );

    if (!decision.allowed) {
      return refused(403, "Not allowed.");
    }

    return yield* sockets.open({ venueId, userId }, request);
  }).pipe(Effect.withSpan("api.board.live"), Effect.scoped);

/**
 * `GET /api/venues/:venueId/board/live`, beside the HttpApi, since it answers
 * with a WebSocket. Needs BoardSockets, AuthSessions and a SQL client on D1.
 */
export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const handler = openBoardSocket({
      authSessions: yield* AuthSessions,
      memberships: yield* Memberships.Memberships,
      sockets: yield* BoardSockets,
    });

    yield* router.add("GET", WideEvent.boardLiveRoute, handler);
  })
).pipe(Layer.provide(Memberships.layer));
