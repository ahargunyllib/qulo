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

/** Why a Venue page sent the User here. */
const noticeText: ReadonlyMap<string, string> = new Map([
  ["left", "You left the Venue. It no longer shows here."],
  ["deleted", "You deleted the Venue. All of its data is erased."],
  // Shown only until the app learns it is signed out, so that a Member of
  // one Venue isn't sent into it first. The sign-in page then says it.
  ["account-deleted", "Your account is deleted. Signing you out…"],
  [
    "not-a-member",
    "You can’t open that Venue. It was deleted, you aren’t its Member anymore, or the link is wrong. If you still need it, ask its Owner for a new Invite.",
  ],
]);

const noticeFor = (notice: string | undefined) =>
  notice === undefined ? undefined : noticeText.get(notice);

/**
 * Where a signed-in User lands. A User with no Venue is asked to create one.
 * A Member of one Venue goes straight to it. A Member of several, such as an
 * Owner who joined another Venue through an Invite, picks one. With a
 * `notice`, such as after leaving a Venue, the page stays to show it.
 */
export const HomePageNoDeps = Html.component({
  name: "HomePage",
  props: Schema.Struct({ notice: Schema.optional(Schema.String) }),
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
    // A notice stays on screen, so the User picks the Venue themselves.
    FoundVenue: ($, { venueId }) =>
      noticeFor($.props.notice) === undefined
        ? $.run(
            AppNavigation.Venue.replace({ params: { venueId } }).pipe(
              Command.map(() => Message.Navigated())
            )
          )
        : $.model,
    Navigated: ($) => $.model,
  },
  view: (h) => {
    const text = noticeFor(h.props.notice);

    const notice =
      text === undefined
        ? null
        : h.p.class("notice").attr("role", "status").children(text);

    return AsyncResult.match(h.queries.venues, {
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
          return notice === null
            ? CreateVenuePage(h, {})
            : h.div.class("stack").children(notice, CreateVenuePage(h, {}));
        }

        if (value.length === 1 && notice === null) {
          return h.p.class("loading").children("Opening your Venue…");
        }

        return h.section.class("stack").children(
          notice,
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
    });
  },
});

export const HomePage = HomePageNoDeps.pipe(
  Component.provide(ListVenues.layer)
);
