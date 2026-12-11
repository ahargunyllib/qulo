import { ownerRoleId } from "@qulo/domain";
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
 * A Member of one Venue goes straight to it. A Member of several, such as an
 * Owner who joined another Venue through an Invite, picks one.
 */
export const HomePageNoDeps = Html.component({
  name: "HomePage",
  model: Schema.Struct({}),
  message: HomeMessage,
  queries: {
    venues: {
      query: ListVenues,
      args: () => ({}),
      // Only one Venue: open it. More than one: the page lists them.
      onChange: (result) =>
        Option.getOrUndefined(
          Option.flatMap(AsyncResult.value(result), (memberships) =>
            Option.map(
              Option.fromNullishOr(
                memberships.length === 1 ? memberships[0] : undefined
              ),
              (membership) =>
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
      onSuccess: ({ value }) => {
        if (value.length === 0) {
          return CreateVenuePage(h, {});
        }

        if (value.length === 1) {
          return h.p.class("loading").children("Opening your Venue…");
        }

        return h.section.class("stack").children(
          h.h1.children("Your Venues"),
          h.ul.class("venue-list").children(
            ...value.map((membership) =>
              h.li.children(
                h.a
                  .class("card venue-link")
                  .attr("href", `/venues/${membership.venue.id}`)
                  .children(
                    h.span
                      .class("venue-link-name")
                      .children(membership.venue.name),
                    h.span
                      .class("muted")
                      .children(
                        membership.role.id === ownerRoleId
                          ? "Owner"
                          : membership.role.name
                      )
                  )
              )
            )
          )
        );
      },
    }),
});

export const HomePage = HomePageNoDeps.pipe(
  Component.provide(ListVenues.layer)
);
