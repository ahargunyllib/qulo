import { Schema } from "effect";
import { Route } from "effect/ui";

// `/api/*` belongs to the Worker and never reaches the app.
export const AppRoute = Route.union({
  Home: Route.make("/"),
  /** Where a Magic link email points. The token is used only when the person presses Continue. */
  MagicLink: Route.make("/sign-in/link", {
    search: { token: Schema.optional(Schema.String) },
  }),
  NotFound: Route.make("/*"),
});

export type AppRoute = typeof AppRoute.Type;
