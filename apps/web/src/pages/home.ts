import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ListVenues } from "../api/venues.ts";
import { AppRoute } from "../routes.ts";
import { CreateVenuePage } from "./create-venue.ts";

const AppNavigation = Router.navigable(AppRoute);

export const HomeMessage = UiSchema.TaggedEnum({
  FoundVenue: { venueId: Schema.String },
  Navigated: {},
});

const Message = HomeMessage;

/**
 * Where a signed-in User lands. A User with no Venue is asked to create one.
 * A User with Venues goes to the first one they joined.
 */
export const HomePageNoDeps = Html.component({
  name: "HomePage",
  model: Schema.Struct({}),
  message: HomeMessage,
  queries: {
    venues: {
      query: ListVenues,
      args: () => ({}),
      onChange: (result) =>
        Option.getOrUndefined(
          Option.flatMap(AsyncResult.value(result), (memberships) =>
            Option.map(Option.fromNullishOr(memberships[0]), (membership) =>
              Message.FoundVenue({ venueId: membership.venue.id })
            )
          )
        ),
    },
  },
}).make({
  init: () => ({}),
  update: {
    FoundVenue: ($, { venueId }) =>
      $.run(
        AppNavigation.Venue.replace({ params: { venueId } }).pipe(
          Command.map(() => Message.Navigated())
        )
      ),
    Navigated: ($) => $.model,
  },
  view: (h) =>
    AsyncResult.match(h.queries.venues, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: () =>
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            "Qulo couldn’t load your Venues. Check your internet connection and reload the page."
          ),
      onSuccess: ({ value }) =>
        value.length === 0
          ? CreateVenuePage(h, {})
          : h.p.class("loading").children("Opening your Venue…"),
    }),
});

export const HomePage = HomePageNoDeps.pipe(
  Component.provide(ListVenues.layer)
);
