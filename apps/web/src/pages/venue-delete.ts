import { confirmsVenueName, ownerRoleId, VenueId } from "@qulo/domain";
import { Match, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { DeleteVenue, GetVenue } from "../api/venues.ts";
import { AppRoute } from "../routes.ts";

const AppNavigation = Router.navigable(AppRoute);

export const VenueDeleteMessage = UiSchema.TaggedEnum({
  /** The User isn't a Member: the Venue is gone, or the link is wrong. */
  NotAMember: {},
  TypedName: { value: Schema.String },
  PressedDelete: {},
  Deleted: {},
  NotDeleted: {
    status: Schema.Literals(["wrong-name", "not-allowed", "failed"]),
  },
  Navigated: {},
});

const Message = VenueDeleteMessage;

const Status = Schema.Literals([
  "editing",
  "deleting",
  "deleted",
  "wrong-name",
  "not-allowed",
  "failed",
]);

const NAME_HINT_ID = "delete-venue-name-hint";

/** Sends the User home, where `notice` says why. */
const goHome = (notice: "deleted" | "not-a-member") =>
  AppNavigation.Home.replace({ search: { notice } }).pipe(
    Command.map(() => Message.Navigated())
  );

/**
 * The Owner deletes the Venue here, after typing its name. It says plainly
 * that everything is erased for good. Anyone else reads that only the Owner
 * can do this.
 */
export const VenueDeletePageNoDeps = Html.component({
  name: "VenueDeletePage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({ typed: Schema.String, status: Status }),
  message: VenueDeleteMessage,
  queries: {
    venue: {
      query: GetVenue,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
      onChange: (result) =>
        Option.exists(
          AsyncResult.error(result),
          (problem) => problem._tag === "VenueNotFound"
        )
          ? Message.NotAMember()
          : undefined,
    },
  },
}).make({
  init: () => ({ typed: "", status: "editing" as const }),
  update: {
    // After deleting, the page goes home with its own notice.
    NotAMember: ($) =>
      $.model.status === "deleting" || $.model.status === "deleted"
        ? $.model
        : $.run(goHome("not-a-member")),
    TypedName: ($, { value }) => $.evolve({ typed: value, status: "editing" }),
    PressedDelete: ($) =>
      $.model.status === "deleting"
        ? $.model
        : $.evolve({ status: "deleting" }).run(
            DeleteVenue.make({
              params: { venueId: VenueId.make($.props.venueId) },
              payload: { name: $.model.typed },
            }).pipe(
              Command.match({
                onSuccess: () => Message.Deleted(),
                onFailure: (failure) =>
                  Match.value(failure).pipe(
                    Match.tagsExhaustive({
                      // Deleted already, such as from another tab.
                      VenueNotFound: () => Message.Deleted(),
                      VenueNameMismatch: () =>
                        Message.NotDeleted({ status: "wrong-name" }),
                      NotAllowed: () =>
                        Message.NotDeleted({ status: "not-allowed" }),
                      InvalidRequest: () =>
                        Message.NotDeleted({ status: "failed" }),
                      HttpApiClientError: () =>
                        Message.NotDeleted({ status: "failed" }),
                      Unauthorized: () =>
                        Message.NotDeleted({ status: "failed" }),
                    })
                  ),
              })
            )
          ),
    Deleted: ($) => $.evolve({ status: "deleted" }).run(goHome("deleted")),
    NotDeleted: ($, { status }) => $.evolve({ status }),
    Navigated: ($) => $.model,
  },
  view: (h, model) => {
    const venueHref = `/venues/${h.props.venueId}`;

    const ownerOnly = h.section
      .class("card stack")
      .children(
        h.h1.children("Only the Owner can delete this Venue"),
        h.p
          .class("muted")
          .children(
            "Deleting a Venue erases all of its data, so only its Owner can do it."
          ),
        h.a
          .class("button button-quiet")
          .attr("href", venueHref)
          .children("Back to your Venue")
      );

    return AsyncResult.match(h.queries.venue, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: (failure) =>
        Option.exists(
          AsyncResult.error(failure),
          (problem) => problem._tag === "VenueNotFound"
        )
          ? h.p.class("loading").children("Taking you to your Venues…")
          : h.p
              .class("alert")
              .attr("role", "alert")
              .children(
                "Qulo couldn’t load this Venue. Check your internet connection and reload the page."
              ),
      onSuccess: ({ value }) => {
        if (value.role.id !== ownerRoleId || model.status === "not-allowed") {
          return ownerOnly;
        }

        const { name } = value.venue;
        const matches = confirmsVenueName(model.typed, name);
        const busy = model.status === "deleting" || model.status === "deleted";

        return h.section.class("stack").children(
          h.a
            .class("back-link")
            .attr("href", `${venueHref}/settings`)
            .children("← Venue settings"),
          h.div.class("card danger-zone stack").children(
            h.h1.children(`Delete ${name}`),
            h.p.children(
              "This erases everything in this Venue for good: its settings, Roles, Members, Invites and history. Every Member loses access right away. You can’t undo this."
            ),
            h.form
              .class("stack")
              .attr("novalidate", "")
              .on("submit", Message.PressedDelete(), { preventDefault: true })
              .children(
                h.div.class("field").children(
                  h.label
                    .class("field-label")
                    .attr("for", "delete-venue-name")
                    .children("Type ", h.strong.children(name), " to confirm"),
                  h.input
                    .class("input")
                    .attrs({
                      id: "delete-venue-name",
                      type: "text",
                      autocomplete: "off",
                      spellcheck: "false",
                      "aria-invalid":
                        model.status === "wrong-name" ? "true" : undefined,
                      "aria-describedby":
                        model.status === "wrong-name"
                          ? NAME_HINT_ID
                          : undefined,
                    })
                    .value(model.typed)
                    .on("input", (input) =>
                      Message.TypedName({ value: input.value })
                    ),
                  model.status === "wrong-name"
                    ? h.p
                        .class("field-error")
                        .attr("id", NAME_HINT_ID)
                        .children(
                          `That isn’t the Venue’s name. Type ${name} exactly, with the same capital letters.`
                        )
                    : null
                ),
                model.status === "failed"
                  ? h.p
                      .class("alert")
                      .attr("role", "alert")
                      .children(
                        "We couldn’t delete the Venue. Check your internet connection and try again."
                      )
                  : null,
                h.div.class("venue-actions").children(
                  h.button
                    .class("button button-danger")
                    .attrs({
                      type: "submit",
                      disabled: matches && !busy ? undefined : "",
                    })
                    .children(busy ? "Deleting…" : "Delete this Venue"),
                  h.a
                    .class("button button-quiet")
                    .attr("href", `${venueHref}/settings`)
                    .children("Keep it")
                )
              )
          )
        );
      },
    });
  },
});

export const VenueDeletePage = VenueDeletePageNoDeps.pipe(
  Component.provide(GetVenue.layer),
  Component.provide(DeleteVenue.layer)
);
