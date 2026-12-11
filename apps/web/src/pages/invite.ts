import type { InviteProblem as InviteProblemType } from "@qulo/domain";
import { InviteProblem, InviteRefusal, User } from "@qulo/domain";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { AcceptInvite, PreviewInvite } from "../api/invites.ts";
import { AppRoute } from "../routes.ts";

const AppNavigation = Router.navigable(AppRoute);

export const InviteMessage = UiSchema.TaggedEnum({
  PressedJoin: {},
  Joined: { venueId: Schema.String },
  Rejected: { problem: InviteProblem },
  Refused: { refusal: InviteRefusal },
  Failed: {},
  Navigated: {},
});

const Message = InviteMessage;

const problemText: Record<InviteProblemType, string> = {
  expired:
    "This Invite has expired. An Invite works for 7 days. Ask the person who invited you to send a new one.",
  revoked:
    "This Invite was revoked, so it no longer works. Ask the person who invited you for a new one.",
  accepted:
    "This Invite was already used to join. Each Invite works once. If you joined with it, open your Venues.",
  unknown:
    "This Invite link doesn’t work. Open the whole link from the email again, or ask for a new Invite.",
};

const isInviteProblem = Schema.is(InviteProblem);

const Status = Schema.Literals(["ready", "joining", "failed"]);

/**
 * Where an Invite link points, once the person is signed in. It shows the
 * Venue and the Role, and joins only when they press Join. It explains an
 * Invite for another email, an expired, revoked or used Invite, and a User
 * who is already a Member.
 */
export const InvitePageNoDeps = Html.component({
  name: "InvitePage",
  props: Schema.Struct({ token: Schema.String, user: User }),
  model: Schema.Struct({
    status: Status,
    /** Set when Join was refused after the page loaded. */
    problem: Schema.NullOr(InviteProblem),
    refusal: Schema.NullOr(InviteRefusal),
  }),
  message: InviteMessage,
  queries: {
    invite: {
      query: PreviewInvite,
      args: ($) => ({ token: $.props.token }),
    },
  },
}).make({
  init: () => ({
    status: "ready" as const,
    problem: null,
    refusal: null,
  }),
  update: {
    PressedJoin: ($) =>
      $.model.status === "joining"
        ? $.model
        : $.evolve({ status: "joining" }).run(
            AcceptInvite.make({ payload: { token: $.props.token } }).pipe(
              Command.match({
                onSuccess: (membership) =>
                  Message.Joined({ venueId: membership.venue.id }),
                onFailure: (failure) => {
                  if (failure._tag === "InviteInvalid") {
                    return Message.Rejected({ problem: failure.problem });
                  }

                  if (
                    failure._tag === "NotAllowed" &&
                    (failure.reason === "wrong-email" ||
                      failure.reason === "already-member")
                  ) {
                    return Message.Refused({ refusal: failure.reason });
                  }

                  return Message.Failed();
                },
              })
            )
          ),
    Joined: ($, { venueId }) =>
      $.run(
        AppNavigation.Venue.replace({ params: { venueId } }).pipe(
          Command.map(() => Message.Navigated())
        )
      ),
    Rejected: ($, { problem }) => $.evolve({ status: "ready", problem }),
    Refused: ($, { refusal }) => $.evolve({ status: "ready", refusal }),
    Failed: ($) => $.evolve({ status: "failed" }),
    Navigated: ($) => $.model,
  },
  view: (h, model) => {
    const goHome = h.a
      .class("button button-quiet")
      .attr("href", "/")
      .children("Go to your Venues");

    const problemCard = (problem: InviteProblemType) =>
      h.section
        .class("card stack")
        .children(
          h.h1.children("This Invite can’t be used"),
          h.p
            .class("alert")
            .attr("role", "alert")
            .children(problemText[problem]),
          goHome
        );

    const cantLoad = h.section
      .class("card stack")
      .children(
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            "Qulo couldn’t load this Invite. Check your internet connection and reload the page."
          ),
        goHome
      );

    if (model.problem !== null) {
      return problemCard(model.problem);
    }

    return AsyncResult.match(h.queries.invite, {
      onInitial: () => h.p.class("loading").children("Loading your Invite…"),
      onFailure: (failure) =>
        Option.match(AsyncResult.error(failure), {
          onSome: (problem) =>
            problem._tag === "InviteInvalid" && isInviteProblem(problem.problem)
              ? problemCard(problem.problem)
              : cantLoad,
          onNone: () => cantLoad,
        }),
      onSuccess: ({ value: invite }) => {
        const refusal = model.refusal ?? Option.getOrNull(invite.refusal);
        const venueHref = `/venues/${invite.venueId}`;

        if (refusal === "already-member") {
          return h.section
            .class("card stack")
            .children(
              h.h1.children(`You’re already in ${invite.venueName}`),
              h.p
                .class("muted")
                .children(
                  "You’re a Member of this Venue already, so this Invite isn’t needed."
                ),
              h.a
                .class("button button-primary button-large")
                .attr("href", venueHref)
                .children(`Open ${invite.venueName}`)
            );
        }

        if (refusal === "wrong-email") {
          return h.section
            .class("card stack")
            .children(
              h.h1.children("This Invite is for another email"),
              h.p
                .class("alert")
                .attr("role", "alert")
                .children(
                  `This Invite to ${invite.venueName} is for ${invite.email}, and you’re signed in as ${h.props.user.email}. Sign out above, then sign in with ${invite.email} to join.`
                )
            );
        }

        return h.section.class("card stack").children(
          h.div
            .class("stack-tight")
            .children(
              h.h1.children(`Join ${invite.venueName}`),
              h.p
                .class("muted")
                .children(
                  `You’re invited to join as ${invite.role.name}. Your Role decides what you can do in this Venue.`
                )
            ),
          model.status === "failed"
            ? h.p
                .class("alert")
                .attr("role", "alert")
                .children(
                  "We couldn’t add you to the Venue. Check your internet connection and try again."
                )
            : null,
          h.button
            .class("button button-primary button-large")
            .attr("type", "button")
            .on("click", Message.PressedJoin())
            .children(
              model.status === "joining"
                ? "Joining…"
                : `Join ${invite.venueName}`
            )
        );
      },
    });
  },
});

export const InvitePage = InvitePageNoDeps.pipe(
  Component.provide(PreviewInvite.layer),
  Component.provide(AcceptInvite.layer)
);
