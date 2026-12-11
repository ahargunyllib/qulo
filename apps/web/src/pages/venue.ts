import {
  actorOfMembership,
  can,
  canManageRoles,
  ownerRoleId,
  VenueId,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetVenue } from "../api/venues.ts";

export const VenueMessage = UiSchema.TaggedEnum({});

/** One Venue the signed-in User is a Member of. It is empty until Tables come. */
export const VenuePageNoDeps = Html.component({
  name: "VenuePage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({}),
  message: VenueMessage,
  queries: {
    venue: {
      query: GetVenue,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    AsyncResult.match(h.queries.venue, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: (failure) =>
        h.section.class("stack").children(
          h.p
            .class("alert")
            .attr("role", "alert")
            .children(
              Option.exists(
                AsyncResult.error(failure),
                (problem) => problem._tag === "VenueNotFound"
              )
                ? "We couldn’t find this Venue. It may not exist, or you may not be one of its Members."
                : "Qulo couldn’t load this Venue. Check your internet connection and reload the page."
            ),
          h.a
            .class("button button-quiet")
            .attr("href", "/")
            .children("Go to your Venues")
        ),
      onSuccess: ({ value }) =>
        h.section.class("stack").children(
          h.div.class("venue-heading").children(
            h.div
              .class("stack-tight")
              .children(
                h.h1.children(value.venue.name),
                h.p
                  .class("muted")
                  .children(
                    value.role.id === ownerRoleId
                      ? "You’re the Owner."
                      : `Your Role: ${value.role.name}.`
                  )
              ),
            // Only what the Member can use. The VenueObject checks again.
            h.div
              .class("venue-actions")
              .children(
                can(
                  actorOfMembership(value),
                  { _tag: "InviteMember", role: { permissions: new Set() } },
                  { demo: false }
                ).allowed
                  ? h.a
                      .class("button button-quiet")
                      .attr("href", `/venues/${value.venue.id}/invites`)
                      .children("Invites")
                  : null,
                canManageRoles(value)
                  ? h.a
                      .class("button button-quiet")
                      .attr("href", `/venues/${value.venue.id}/roles`)
                      .children("Roles")
                  : null,
                can(
                  actorOfMembership(value),
                  { _tag: "EditSettings" },
                  { demo: false }
                ).allowed
                  ? h.a
                      .class("button button-quiet")
                      .attr("href", `/venues/${value.venue.id}/settings`)
                      .children("Venue settings")
                  : null
              )
          ),
          h.div
            .class("card empty-state")
            .children(
              h.h2.children("Nothing here yet"),
              h.p
                .class("muted")
                .children(
                  "Your Venue is ready. Your Tables, rates and menu will show here once you add them."
                )
            )
        ),
    }),
});

export const VenuePage = VenuePageNoDeps.pipe(
  Component.provide(GetVenue.layer)
);
