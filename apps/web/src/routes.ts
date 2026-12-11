import { Schema } from "effect";
import { Route } from "effect/ui";

// `/api/*` belongs to the Worker and never reaches the app.
export const AppRoute = Route.union({
  /** `signInError` explains why a Google sign-in came back here. */
  Home: Route.make("/", {
    search: { signInError: Schema.optional(Schema.String) },
  }),
  /** Where a Magic link email points. The token is used only when the person presses Continue. */
  MagicLink: Route.make("/sign-in/link", {
    search: { token: Schema.optional(Schema.String) },
  }),
  /** A Venue's settings, for a Member who can change them. */
  VenueSettings: Route.make("/venues/:venueId/settings", {
    params: { venueId: Schema.String },
  }),
  /** One Venue the signed-in User is a Member of. */
  Venue: Route.make("/venues/:venueId", {
    params: { venueId: Schema.String },
  }),
  NotFound: Route.make("/*"),
});

export type AppRoute = typeof AppRoute.Type;
