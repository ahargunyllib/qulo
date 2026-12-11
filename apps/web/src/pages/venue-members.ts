import type {
  Actor,
  Decision,
  MemberSummary,
  Membership,
  Role,
} from "@qulo/domain";
import {
  actorOfMembership,
  can,
  ownerRoleId,
  RoleId,
  UserId,
  VenueId,
} from "@qulo/domain";
import { DateTime, Match, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import {
  ChangeMemberRole,
  GetVenue,
  HandOverOwner,
  ListMembers,
  RemoveMember,
} from "../api/venues.ts";

/** What the person opened on one Member's row. */
const Opened = Schema.Struct({
  userId: Schema.String,
  action: Schema.Literals(["change-role", "remove", "hand-over"]),
});

type Opened = typeof Opened.Type;

/** A refusal or failure, shown on the Member's row. */
const Problem = Schema.Struct({ userId: Schema.String, text: Schema.String });

/** How the page names a Member: their name, or else their email. */
const nameOf = (member: MemberSummary) =>
  Option.getOrElse(member.name, () => member.email);

/**
 * Why the API refused, in words. `name` is the Member the action was for.
 * Any reason not listed is a failure the person can retry.
 */
const refusalText = (
  failure: { readonly _tag: string; readonly reason?: string },
  name: string
) =>
  Match.value(
    failure._tag === "NotAllowed" ? failure.reason : failure._tag
  ).pipe(
    Match.withReturnType<string>(),
    Match.when("not-own-role", () => "You can’t change your own Role."),
    Match.when(
      "owner-is-fixed",
      () =>
        "The Owner can’t be removed or given another Role. Only the Owner can hand the Owner Role to someone else."
    ),
    Match.when(
      "grants-more-than-held",
      () =>
        "That Role holds a Permission your own Role doesn’t, so you can’t give it. Pick another Role."
    ),
    Match.when(
      "owner-only",
      () => "Only the Owner can hand over the Owner Role."
    ),
    Match.when("already-owner", () => `${name} is already the Owner.`),
    Match.when(
      "owns-a-venue",
      () =>
        `${name} already owns another Venue. A person can own only one Venue, so they can’t take this one.`
    ),
    Match.when(
      "missing-permission",
      () => "Your Role can’t manage Members. Ask your Venue’s Owner."
    ),
    Match.when(
      "MemberNotFound",
      () => `${name} is no longer a Member. Reload the page.`
    ),
    Match.when(
      "RoleNotFound",
      () => "That Role no longer exists. Reload the page and pick another."
    ),
    Match.orElse(
      () =>
        "We couldn’t save the change. Check your internet connection and try again."
    )
  );

export const VenueMembersMessage = UiSchema.TaggedEnum({
  PressedOpen: { opened: Opened, choice: Schema.String },
  PressedCancel: {},
  ChangedChoice: { value: Schema.String },
  ConfirmedChangeRole: { userId: Schema.String, name: Schema.String },
  ConfirmedRemove: { userId: Schema.String, name: Schema.String },
  ConfirmedHandOver: { userId: Schema.String, name: Schema.String },
  Done: { notice: Schema.String },
  Failed: { problem: Problem },
});

const Message = VenueMembersMessage;

/** The Role picked first when handing over: Admin if the Venue has it. */
const suggestedKeep = (roles: readonly Role[]) =>
  (roles.find((role) => role.name === "Admin") ?? roles[0])?.id ?? "";

/** Who a Member is to the signed-in User, `me`, for `can()`. */
const targetOf = (member: MemberSummary, me: string) => ({
  isSelf: member.userId === me,
  isOwner: member.role.id === ownerRoleId,
});

/** The Roles the actor may give this Member, per `can()`. */
const grantable = (
  actor: Actor,
  member: MemberSummary,
  me: string,
  roles: readonly Role[]
) =>
  roles.filter(
    (role) =>
      can(
        actor,
        {
          _tag: "ChangeMemberRole",
          member: targetOf(member, me),
          role: { permissions: new Set(role.permissions) },
        },
        { demo: false }
      ).allowed
  );

/**
 * A note on why the actor can't change this Member's Role, from `can()`'s
 * reason, or null when they can or the buttons say enough.
 */
const whyNot = (
  decision: Decision,
  target: { readonly isSelf: boolean; readonly isOwner: boolean }
) => {
  if (decision.allowed) {
    return null;
  }

  if (target.isOwner && target.isSelf) {
    return "You’re the Owner, so your Role stays Owner. To pass it on, hand over the Owner Role to another Member.";
  }

  if (target.isOwner) {
    return "The Owner can’t be removed or given another Role.";
  }

  return target.isSelf
    ? "You can’t change your own Role. To leave, use Leave this Venue on the Venue page."
    : null;
};

/**
 * The Venue's Members, for a Member whose Role can manage them: each Member's
 * name or email, Role and join date. Change a Member's Role, remove a Member,
 * and, for the Owner, hand over the Owner Role. Each button shows only when
 * `can()` allows it. The VenueObject checks again.
 */
export const VenueMembersPageNoDeps = Html.component({
  name: "VenueMembersPage",
  /** `userId`: the signed-in User, to find their own row. */
  props: Schema.Struct({ venueId: Schema.String, userId: Schema.String }),
  model: Schema.Struct({
    opened: Schema.NullOr(Opened),
    /** The Role picked in the open form: the new Role, or the Role to keep. */
    choice: Schema.String,
    busy: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    notice: Schema.NullOr(Schema.String),
  }),
  message: VenueMembersMessage,
  queries: {
    members: {
      query: ListMembers,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
    venue: {
      query: GetVenue,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({
    opened: null,
    choice: "",
    busy: false,
    problem: null,
    notice: null,
  }),
  update: {
    PressedOpen: ($, { opened, choice }) =>
      $.model.busy
        ? $.model
        : $.evolve({ opened, choice, problem: null, notice: null }),
    PressedCancel: ($) => $.evolve({ opened: null, problem: null }),
    ChangedChoice: ($, { value }) => $.evolve({ choice: value, problem: null }),
    ConfirmedChangeRole: ($, { userId, name }) =>
      $.model.busy
        ? $.model
        : $.evolve({ busy: true, problem: null }).run(
            ChangeMemberRole.make({
              params: {
                venueId: VenueId.make($.props.venueId),
                userId: UserId.make(userId),
              },
              payload: { roleId: RoleId.make($.model.choice) },
            }).pipe(
              Command.match({
                onSuccess: () =>
                  Message.Done({ notice: `Changed the Role of ${name}.` }),
                onFailure: (failure) =>
                  Message.Failed({
                    problem: { userId, text: refusalText(failure, name) },
                  }),
              })
            )
          ),
    ConfirmedRemove: ($, { userId, name }) =>
      $.model.busy
        ? $.model
        : $.evolve({ busy: true, problem: null }).run(
            RemoveMember.make({
              params: {
                venueId: VenueId.make($.props.venueId),
                userId: UserId.make(userId),
              },
            }).pipe(
              Command.match({
                onSuccess: () =>
                  Message.Done({
                    notice: `Removed ${name}. They lost access to the Venue.`,
                  }),
                onFailure: (failure) =>
                  Message.Failed({
                    problem: { userId, text: refusalText(failure, name) },
                  }),
              })
            )
          ),
    ConfirmedHandOver: ($, { userId, name }) =>
      $.model.busy
        ? $.model
        : $.evolve({ busy: true, problem: null }).run(
            HandOverOwner.make({
              params: { venueId: VenueId.make($.props.venueId) },
              payload: {
                to: UserId.make(userId),
                keepRoleId: RoleId.make($.model.choice),
              },
            }).pipe(
              Command.match({
                onSuccess: () =>
                  Message.Done({ notice: `${name} is now the Owner.` }),
                onFailure: (failure) =>
                  Message.Failed({
                    problem: { userId, text: refusalText(failure, name) },
                  }),
              })
            )
          ),
    Done: ($, { notice }) =>
      $.evolve({ busy: false, opened: null, problem: null, notice }),
    Failed: ($, { problem }) => $.evolve({ busy: false, problem }),
  },
  view: (h, model) => {
    const venueHref = `/venues/${h.props.venueId}`;

    const back = h.a
      .class("back-link")
      .attr("href", venueHref)
      .children("← Your Venue");

    const cantManage = h.section
      .class("card stack")
      .children(
        h.h1.children("You can’t manage Members"),
        h.p
          .class("muted")
          .children(
            "Your Role doesn’t include managing Members. If someone’s Role needs to change, ask your Venue’s Owner."
          ),
        h.a
          .class("button button-quiet")
          .attr("href", venueHref)
          .children("Back to your Venue")
      );

    const notFound = h.section
      .class("stack")
      .children(
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            "We couldn’t find this Venue. It may not exist, or you may not be one of its Members."
          ),
        h.a
          .class("button button-quiet")
          .attr("href", "/")
          .children("Go to your Venues")
      );

    const cantLoad = h.p
      .class("alert")
      .attr("role", "alert")
      .children(
        "Qulo couldn’t load your Members. Check your internet connection and reload the page."
      );

    const roleSelect = (id: string, roles: readonly Role[]) =>
      h.select
        .class("input")
        .attr("id", id)
        .value(model.choice)
        .on("change", ({ value }) => Message.ChangedChoice({ value }))
        .children(
          ...roles.map((role) =>
            h.option.attr("value", role.id).children(role.name)
          )
        );

    const cancel = h.button
      .class("button button-quiet")
      .attr("type", "button")
      .on("click", Message.PressedCancel())
      .children("Cancel");

    /** The open form or confirmation on a Member's row, if any. */
    const openArea = (
      member: MemberSummary,
      venueName: string,
      offered: readonly Role[],
      roles: readonly Role[]
    ) => {
      const { opened } = model;
      const name = nameOf(member);

      if (opened === null || opened.userId !== member.userId) {
        return null;
      }

      return Match.value(opened.action).pipe(
        Match.when("change-role", () => {
          const id = `role-for-${member.userId}`;

          return h.form
            .class("stack-tight")
            .attr("aria-label", `Change the Role of ${name}`)
            .on(
              "submit",
              Message.ConfirmedChangeRole({ userId: member.userId, name }),
              { preventDefault: true }
            )
            .children(
              h.div
                .class("field")
                .children(
                  h.label
                    .class("field-label")
                    .attr("for", id)
                    .children("New Role"),
                  roleSelect(id, offered),
                  h.p
                    .class("field-hint")
                    .children(
                      "You can only give Roles with Permissions your own Role holds. The new Role applies from their next action."
                    )
                ),
              h.div.class("venue-actions").children(
                h.button
                  .class("button button-primary")
                  .attr("type", "submit")
                  .children(model.busy ? "Saving…" : "Save Role"),
                cancel
              )
            );
        }),
        Match.when("remove", () =>
          h.div
            .class("stack-tight")
            .attr("role", "alert")
            .children(
              h.p.children(
                `Remove ${name} from ${venueName}? They lose access right away. You can invite them again later.`
              ),
              h.div.class("venue-actions").children(
                h.button
                  .class("button button-danger")
                  .attr("type", "button")
                  .on(
                    "click",
                    Message.ConfirmedRemove({ userId: member.userId, name })
                  )
                  .children(model.busy ? "Removing…" : "Remove"),
                cancel
              )
            )
        ),
        Match.when("hand-over", () => {
          const id = `keep-for-${member.userId}`;

          return h.form
            .class("stack-tight")
            .attrs({
              role: "alert",
              "aria-label": `Hand over the Owner Role to ${name}`,
            })
            .on(
              "submit",
              Message.ConfirmedHandOver({ userId: member.userId, name }),
              { preventDefault: true }
            )
            .children(
              h.p.children(
                `Make ${name} the Owner of ${venueName}? They get every Permission, and only they can hand the Owner Role back. You stay a Member with the Role you pick.`
              ),
              h.div
                .class("field")
                .children(
                  h.label
                    .class("field-label")
                    .attr("for", id)
                    .children("Your Role after"),
                  roleSelect(id, roles)
                ),
              h.div.class("venue-actions").children(
                h.button
                  .class("button button-danger")
                  .attr("type", "submit")
                  .children(
                    model.busy ? "Handing over…" : `Make ${name} the Owner`
                  ),
                cancel
              )
            );
        }),
        Match.exhaustive
      );
    };

    const memberCard = (
      actor: Actor,
      venue: Membership,
      member: MemberSummary,
      roles: readonly Role[],
      timeZone: DateTime.TimeZone
    ) => {
      const me = h.props.userId;
      const target = targetOf(member, me);
      const name = nameOf(member);
      const offered = grantable(actor, member, me, roles);

      const change = can(
        actor,
        {
          _tag: "ChangeMemberRole",
          member: target,
          role: { permissions: new Set() },
        },
        { demo: false }
      );

      // Removing yourself is leaving, which the Venue page offers.
      const removable =
        !target.isSelf &&
        can(actor, { _tag: "RemoveMember", member: target }, { demo: false })
          .allowed;

      const handable = can(
        actor,
        { _tag: "HandOverOwner", to: target, toOwnsAVenue: false },
        { demo: false }
      ).allowed;

      const isOpen = model.opened?.userId === member.userId;

      const problem =
        model.problem !== null && model.problem.userId === member.userId
          ? model.problem.text
          : null;

      const joined = DateTime.formatIntl(
        member.joinedAt,
        new Intl.DateTimeFormat("en-GB", {
          dateStyle: "medium",
          timeZone: DateTime.zoneToString(timeZone),
        })
      );

      return h.li.class("card stack role-card").children(
        h.div.class("role-heading").children(
          h.div
            .class("stack-tight")
            .children(
              h.h2
                .class("role-name")
                .children(target.isSelf ? `${name} (you)` : name),
              Option.isSome(member.name)
                ? h.span.class("muted member-email").children(member.email)
                : null,
              h.span
                .class("muted")
                .children(`${member.role.name} · joined ${joined}`)
            ),
          isOpen
            ? null
            : h.div.class("venue-actions").children(
                change.allowed && offered.length > 0
                  ? h.button
                      .class("button button-quiet")
                      .attrs({
                        type: "button",
                        "aria-label": `Change the Role of ${name}`,
                      })
                      .on(
                        "click",
                        Message.PressedOpen({
                          opened: {
                            userId: member.userId,
                            action: "change-role",
                          },
                          choice:
                            offered.find((role) => role.id === member.role.id)
                              ?.id ??
                            offered[0]?.id ??
                            "",
                        })
                      )
                      .children("Change Role")
                  : null,
                removable
                  ? h.button
                      .class("button button-quiet")
                      .attrs({ type: "button", "aria-label": `Remove ${name}` })
                      .on(
                        "click",
                        Message.PressedOpen({
                          opened: { userId: member.userId, action: "remove" },
                          choice: "",
                        })
                      )
                      .children("Remove")
                  : null,
                handable && roles.length > 0
                  ? h.button
                      .class("button button-quiet")
                      .attrs({
                        type: "button",
                        "aria-label": `Hand over the Owner Role to ${name}`,
                      })
                      .on(
                        "click",
                        Message.PressedOpen({
                          opened: {
                            userId: member.userId,
                            action: "hand-over",
                          },
                          choice: suggestedKeep(roles),
                        })
                      )
                      .children("Hand over Owner")
                  : null
              )
        ),
        isOpen ? null : mutedNote(whyNot(change, target)),
        problem === null
          ? null
          : h.p.class("alert").attr("role", "alert").children(problem),
        openArea(member, venue.venue.name, offered, roles)
      );
    };

    const mutedNote = (text: string | null) =>
      text === null ? null : h.p.class("muted").children(text);

    return AsyncResult.match(
      AsyncResult.all({ members: h.queries.members, venue: h.queries.venue }),
      {
        onInitial: () => h.p.class("loading").children("Loading…"),
        onFailure: (failure) =>
          Option.match(AsyncResult.error(failure), {
            onSome: (problem) =>
              Match.value(problem).pipe(
                Match.tagsExhaustive({
                  NotAllowed: () => cantManage,
                  VenueNotFound: () => notFound,
                  HttpApiClientError: () => cantLoad,
                  InvalidRequest: () => cantLoad,
                  Unauthorized: () => cantLoad,
                })
              ),
            onNone: () => cantLoad,
          }),
        onSuccess: ({ value: { members, venue } }) => {
          const actor = actorOfMembership(venue);

          return h.section
            .class("stack")
            .children(
              h.div
                .class("stack-tight")
                .children(
                  back,
                  h.h1.children("Members"),
                  h.p
                    .class("muted")
                    .children(
                      "Everyone who works in this Venue, with their Role. To add someone, send them an Invite."
                    )
                ),
              model.notice === null
                ? null
                : h.p
                    .class("notice")
                    .attr("role", "status")
                    .children(model.notice),
              h.ul
                .class("role-list")
                .children(
                  ...members.members.map((member) =>
                    memberCard(
                      actor,
                      venue,
                      member,
                      members.roles,
                      members.timeZone
                    )
                  )
                )
            );
        },
      }
    );
  },
});

export const VenueMembersPage = VenueMembersPageNoDeps.pipe(
  Component.provide(ListMembers.layer),
  Component.provide(GetVenue.layer),
  Component.provide(ChangeMemberRole.layer),
  Component.provide(RemoveMember.layer),
  Component.provide(HandOverOwner.layer)
);
