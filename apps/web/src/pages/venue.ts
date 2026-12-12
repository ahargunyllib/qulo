import {
  actorOfMembership,
  can,
  canAddOrders,
  canApplyDiscounts,
  canManageMembers,
  canManageMenu,
  canManageRates,
  canManageRoles,
  canManageTables,
  canSetMenuAvailability,
  canReserveTables,
  canMoveSessions,
  canOverrideLines,
  canOverrideOrders,
  canOverrideSessionTimes,
  canStartSessions,
  canStopSessions,
  canVoidOrders,
  checkoutAllowed,
  correctionAllowed,
  ownerRoleId,
  reportAccess,
  VenueId,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetVenue, LeaveVenue } from "../api/venues.ts";
import { BoardView } from "../components/board.ts";
import { AppRoute } from "../routes.ts";

const AppNavigation = Router.navigable(AppRoute);

export const VenueMessage = UiSchema.TaggedEnum({
  /** The User isn't a Member: they left, were removed, or the link is wrong. */
  NotAMember: {},
  PressedLeave: {},
  PressedStay: {},
  ConfirmedLeave: {},
  Left: {},
  NotLeft: { text: Schema.String },
  Navigated: {},
});

const Message = VenueMessage;

/** Sends the User home, where `notice` says why. */
const goHome = (notice: "left" | "not-a-member") =>
  AppNavigation.Home.replace({ search: { notice } }).pipe(
    Command.map(() => Message.Navigated())
  );

/**
 * One Venue the signed-in User is a Member of, with its Board: the Venue's
 * main page. Every Member sees the Board, and starts or stops Sessions and
 * reserves Tables on it if their Role allows. A Member who isn't the Owner
 * can leave the Venue here. A User who isn't a Member, such as one just removed, goes home with a
 * message.
 */
export const VenuePageNoDeps = Html.component({
  name: "VenuePage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({
    confirmingLeave: Schema.Boolean,
    leaving: Schema.Boolean,
    leaveProblem: Schema.NullOr(Schema.String),
  }),
  message: VenueMessage,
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
  init: () => ({ confirmingLeave: false, leaving: false, leaveProblem: null }),
  update: {
    NotAMember: ($) =>
      $.model.leaving ? $.model : $.run(goHome("not-a-member")),
    PressedLeave: ($) =>
      $.evolve({ confirmingLeave: true, leaveProblem: null }),
    PressedStay: ($) => $.evolve({ confirmingLeave: false }),
    ConfirmedLeave: ($) =>
      $.model.leaving
        ? $.model
        : $.evolve({ leaving: true, leaveProblem: null }).run(
            LeaveVenue.make({
              params: { venueId: VenueId.make($.props.venueId) },
            }).pipe(
              Command.match({
                onSuccess: () => Message.Left(),
                onFailure: (failure) =>
                  Message.NotLeft({
                    text:
                      failure._tag === "NotAllowed" &&
                      failure.reason === "owner-is-fixed"
                        ? "You’re the Owner, so you can’t leave. Hand over the Owner Role to another Member first."
                        : "We couldn’t take you out of this Venue. Check your internet connection and try again.",
                  }),
              })
            )
          ),
    Left: ($) => $.run(goHome("left")),
    NotLeft: ($, { text }) =>
      $.evolve({ leaving: false, confirmingLeave: false, leaveProblem: text }),
    Navigated: ($) => $.model,
  },
  view: (h, model) =>
    AsyncResult.match(h.queries.venue, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: (failure) =>
        Option.exists(
          AsyncResult.error(failure),
          (problem) => problem._tag === "VenueNotFound"
        )
          ? h.p.class("loading").children("Taking you to your Venues…")
          : h.section
              .class("stack")
              .children(
                h.p
                  .class("alert")
                  .attr("role", "alert")
                  .children(
                    "Qulo couldn’t load this Venue. Check your internet connection and reload the page."
                  ),
                h.a
                  .class("button button-quiet")
                  .attr("href", "/")
                  .children("Go to your Venues")
              ),
      onSuccess: ({ value }) => {
        const actor = actorOfMembership(value);
        const isOwner = value.role.id === ownerRoleId;
        const membersHref = `/venues/${value.venue.id}/members`;

        const leaveArea = () => {
          if (isOwner) {
            return h.p
              .class("muted")
              .children(
                "You’re the Owner, so you can’t leave this Venue. To leave, first hand over the Owner Role on the ",
                h.a.attr("href", membersHref).children("Members page"),
                "."
              );
          }

          if (!model.confirmingLeave) {
            return h.div.children(
              h.button
                .class("button button-quiet")
                .attr("type", "button")
                .on("click", Message.PressedLeave())
                .children("Leave this Venue")
            );
          }

          return h.div
            .class("stack-tight")
            .attr("role", "alert")
            .children(
              h.p.children(
                `Leave ${value.venue.name}? You lose access right away. To come back, you need a new Invite.`
              ),
              h.div.class("venue-actions").children(
                h.button
                  .class("button button-danger")
                  .attr("type", "button")
                  .on("click", Message.ConfirmedLeave())
                  .children(model.leaving ? "Leaving…" : "Leave"),
                h.button
                  .class("button button-quiet")
                  .attr("type", "button")
                  .on("click", Message.PressedStay())
                  .children("Stay")
              )
            );
        };

        return h.section.class("stack").children(
          h.div.class("venue-heading").children(
            h.div
              .class("stack-tight")
              .children(
                h.h1.children(value.venue.name),
                h.p
                  .class("muted")
                  .children(
                    isOwner
                      ? "You’re the Owner."
                      : `Your Role: ${value.role.name}.`
                  )
              ),
            // Only what the Member can use. The VenueObject checks again.
            h.div.class("venue-actions").children(
              // Any Member may see paid Bills and who owes what.
              h.a
                .class("button button-quiet")
                .attr("href", `/venues/${value.venue.id}/paid-bills`)
                .children("Paid Bills"),
              h.a
                .class("button button-quiet")
                .attr("href", `/venues/${value.venue.id}/balances-owed`)
                .children("Balances owed"),
              reportAccess(value) === "none"
                ? null
                : h.a
                    .class("button button-quiet")
                    .attr("href", `/venues/${value.venue.id}/reports`)
                    .children("Reports"),
              canManageTables(value)
                ? h.a
                    .class("button button-quiet")
                    .attr("href", `/venues/${value.venue.id}/tables`)
                    .children("Tables")
                : null,
              canManageRates(value)
                ? h.a
                    .class("button button-quiet")
                    .attr("href", `/venues/${value.venue.id}/rates`)
                    .children("Rates")
                : null,
              canManageRates(value)
                ? h.a
                    .class("button button-quiet")
                    .attr("href", `/venues/${value.venue.id}/packages`)
                    .children("Packages")
                : null,
              canManageMenu(value) || canSetMenuAvailability(value)
                ? h.a
                    .class("button button-quiet")
                    .attr("href", `/venues/${value.venue.id}/menu`)
                    .children("Menu")
                : null,
              canManageMembers(value)
                ? h.a
                    .class("button button-quiet")
                    .attr("href", membersHref)
                    .children("Members")
                : null,
              can(
                actor,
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
              can(actor, { _tag: "EditSettings" }, { demo: false }).allowed
                ? h.a
                    .class("button button-quiet")
                    .attr("href", `/venues/${value.venue.id}/settings`)
                    .children("Venue settings")
                : null
            )
          ),
          BoardView(h, {
            key: value.venue.id,
            props: {
              venueId: value.venue.id,
              canStart: canStartSessions(value),
              canMove: canMoveSessions(value),
              canStop: canStopSessions(value),
              canReserve: canReserveTables(value),
              canOverrideTimes: canOverrideSessionTimes(value),
              canAddOrders: canAddOrders(value),
              canVoidOrders: canVoidOrders(value),
              canApplyDiscounts: canApplyDiscounts(value),
              canOverrideOrders: canOverrideOrders(value),
              canOverrideLines: canOverrideLines(value),
              canPay: checkoutAllowed(value).payments,
              canKeepBalances: checkoutAllowed(value).balancesOwed,
              canWriteOff: checkoutAllowed(value).writeOffs,
              canCorrect: correctionAllowed(value),
              canSetMenuAvailability: canSetMenuAvailability(value),
              canManageRates: canManageRates(value),
              canManageTables: canManageTables(value),
            },
          }),
          h.div
            .class("stack-tight")
            .children(
              model.leaveProblem === null
                ? null
                : h.p
                    .class("alert")
                    .attr("role", "alert")
                    .children(model.leaveProblem),
              leaveArea()
            )
        );
      },
    }),
});

export const VenuePage = VenuePageNoDeps.pipe(
  Component.provide(GetVenue.layer),
  Component.provide(LeaveVenue.layer)
);
