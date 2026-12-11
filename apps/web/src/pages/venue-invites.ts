import type { InviteEmail as InviteEmailType } from "@qulo/api";
import { InviteEmail } from "@qulo/api";
import type { Invite } from "@qulo/domain";
import {
  canManageRoles,
  EmailInput,
  InviteId,
  RoleId,
  VenueId,
} from "@qulo/domain";
import { DateTime, Match, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import {
  GetVenue,
  ListInvites,
  RevokeInvite,
  SendInvite,
} from "../api/venues.ts";
import { CopyText } from "../components/copy-text.ts";

const decodeEmail = Schema.decodeUnknownOption(EmailInput);

/** Why an Invite wasn't sent. */
const SendProblem = Schema.Literals([
  "already-invited",
  "already-a-member",
  "role-not-found",
  "not-allowed",
  "failed",
]);

type SendProblem = typeof SendProblem.Type;

const sendProblemText: Record<SendProblem, string> = {
  "already-invited":
    "This email already has a pending Invite. Revoke it below to send a new one.",
  "already-a-member": "This person is already a Member of your Venue.",
  "role-not-found": "That Role no longer exists. Reload the page and pick one.",
  "not-allowed":
    "Your Role can’t invite people with this Role. Pick a Role with only what your own Role allows.",
  failed:
    "We couldn’t send the Invite. Check your internet connection and try again.",
};

const emailText: Record<InviteEmailType, string> = {
  sent: "We emailed the Invite. You can also copy the link and send it yourself.",
  "not-set-up":
    "Email isn’t set up for Qulo yet, so we didn’t send an email. Copy the link and send it yourself, for example in a chat.",
  limited:
    "Qulo has sent all the invite emails it can today, so we didn’t send one. Copy the link and send it yourself.",
  failed: "We couldn’t email the Invite. Copy the link and send it yourself.",
};

export const VenueInvitesMessage = UiSchema.TaggedEnum({
  LoadedRoles: { roleId: Schema.String },
  UpdatedEmail: { value: Schema.String },
  ChangedRole: { value: Schema.String },
  PressedInvite: {},
  Invited: { to: Schema.String, link: Schema.String, email: InviteEmail },
  NotSent: { problem: SendProblem },
  PressedCopy: {},
  Copied: { copied: Schema.Boolean },
  PressedRevoke: { inviteId: Schema.String },
  Revoked: {},
  RevokeFailed: {},
});

const Message = VenueInvitesMessage;

const EMAIL_ERROR_ID = "invite-email-error";

/** The new Invite's link, shown once: Qulo keeps only a hash of its token. */
const SentLink = Schema.Struct({
  to: Schema.String,
  link: Schema.String,
  email: InviteEmail,
});

/** The Role picked first: Cashier if the Venue has it, else the first one. */
const suggestedRole = (
  roles: readonly { readonly id: string; readonly name: string }[]
) => (roles.find((role) => role.name === "Cashier") ?? roles[0])?.id;

/**
 * The Venue's pending Invites, for a Member whose Role can invite. Invite an
 * email with a Role, copy the new link, and revoke an Invite.
 */
export const VenueInvitesPageNoDeps = Html.component({
  name: "VenueInvitesPage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({
    email: Schema.String,
    emailInvalid: Schema.Boolean,
    roleId: Schema.String,
    status: Schema.Literals(["editing", "sending"]),
    problem: Schema.NullOr(SendProblem),
    sent: Schema.NullOr(SentLink),
    copied: Schema.NullOr(Schema.Boolean),
    revoking: Schema.NullOr(Schema.String),
    revokeFailed: Schema.Boolean,
  }),
  message: VenueInvitesMessage,
  queries: {
    invites: {
      query: ListInvites,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
      onChange: (result) =>
        Option.getOrUndefined(
          Option.flatMap(AsyncResult.value(result), ({ roles }) =>
            Option.map(Option.fromNullishOr(suggestedRole(roles)), (roleId) =>
              Message.LoadedRoles({ roleId })
            )
          )
        ),
    },
    venue: {
      query: GetVenue,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({
    email: "",
    emailInvalid: false,
    roleId: "",
    status: "editing" as const,
    problem: null,
    sent: null,
    copied: null,
    revoking: null,
    revokeFailed: false,
  }),
  update: {
    // Picks a Role once. A later answer never changes the person's choice.
    LoadedRoles: ($, { roleId }) =>
      $.model.roleId === "" ? $.evolve({ roleId }) : $.model,
    UpdatedEmail: ($, { value }) =>
      $.evolve({ email: value, emailInvalid: false, problem: null }),
    ChangedRole: ($, { value }) => $.evolve({ roleId: value, problem: null }),
    PressedInvite: ($) => {
      if ($.model.status === "sending") {
        return $.model;
      }

      return Option.match(decodeEmail($.model.email), {
        onNone: () => $.evolve({ emailInvalid: true }),
        onSome: (email) =>
          $.evolve({
            status: "sending",
            problem: null,
            sent: null,
            copied: null,
          }).run(
            SendInvite.make({
              params: { venueId: VenueId.make($.props.venueId) },
              payload: { email, roleId: RoleId.make($.model.roleId) },
            }).pipe(
              Command.match({
                onSuccess: (sent) =>
                  Message.Invited({
                    to: sent.invite.email,
                    link: sent.link,
                    email: sent.email,
                  }),
                onFailure: (failure) =>
                  Message.NotSent({
                    problem: Match.value(failure).pipe(
                      Match.tagsExhaustive({
                        InviteConflict: ({ reason }): SendProblem => reason,
                        RoleNotFound: (): SendProblem => "role-not-found",
                        NotAllowed: (): SendProblem => "not-allowed",
                        InvalidRequest: (): SendProblem => "failed",
                        VenueNotFound: (): SendProblem => "failed",
                        Unauthorized: (): SendProblem => "failed",
                        HttpApiClientError: (): SendProblem => "failed",
                      })
                    ),
                  }),
              })
            )
          ),
      });
    },
    Invited: ($, sent) =>
      $.evolve({ status: "editing", email: "", sent, copied: null }),
    NotSent: ($, { problem }) => $.evolve({ status: "editing", problem }),
    PressedCopy: ($) =>
      $.model.sent === null
        ? $.model
        : $.run(
            CopyText.make({ text: $.model.sent.link }).pipe(
              Command.map((copied) => Message.Copied({ copied }))
            )
          ),
    Copied: ($, { copied }) => $.evolve({ copied }),
    PressedRevoke: ($, { inviteId }) =>
      $.model.revoking === null
        ? $.evolve({ revoking: inviteId, revokeFailed: false }).run(
            RevokeInvite.make({
              params: {
                venueId: VenueId.make($.props.venueId),
                inviteId: InviteId.make(inviteId),
              },
            }).pipe(
              Command.match({
                onSuccess: () => Message.Revoked(),
                onFailure: () => Message.RevokeFailed(),
              })
            )
          )
        : $.model,
    Revoked: ($) => $.evolve({ revoking: null }),
    RevokeFailed: ($) => $.evolve({ revoking: null, revokeFailed: true }),
  },
  view: (h, model) => {
    const venueHref = `/venues/${h.props.venueId}`;

    const back = h.a
      .class("back-link")
      .attr("href", venueHref)
      .children("← Your Venue");

    const cantInvite = h.section
      .class("card stack")
      .children(
        h.h1.children("You can’t invite people"),
        h.p
          .class("muted")
          .children(
            "Your Role doesn’t include inviting people. If someone needs to join, ask your Venue’s Owner."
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
        "Qulo couldn’t load your Invites. Check your internet connection and reload the page."
      );

    const pendingRow = (invite: Invite, timeZone: DateTime.TimeZone) =>
      h.li.class("invite-row").children(
        h.div.class("stack-tight").children(
          h.span.class("invite-email").children(invite.email),
          h.span.class("muted").children(
            `${invite.role.name} · expires ${DateTime.formatIntl(
              invite.expiresAt,
              new Intl.DateTimeFormat("en-GB", {
                dateStyle: "medium",
                timeStyle: "short",
                timeZone: DateTime.zoneToString(timeZone),
              })
            )}`
          )
        ),
        h.button
          .class("button button-quiet")
          .attrs({
            type: "button",
            "aria-label": `Revoke the Invite for ${invite.email}`,
          })
          .on("click", Message.PressedRevoke({ inviteId: invite.id }))
          .children(model.revoking === invite.id ? "Revoking…" : "Revoke")
      );

    return AsyncResult.match(h.queries.invites, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: (failure) =>
        Option.match(AsyncResult.error(failure), {
          onSome: (problem) =>
            Match.value(problem).pipe(
              Match.tagsExhaustive({
                NotAllowed: () => cantInvite,
                VenueNotFound: () => notFound,
                HttpApiClientError: () => cantLoad,
                InvalidRequest: () => cantLoad,
                Unauthorized: () => cantLoad,
              })
            ),
          onNone: () => cantLoad,
        }),
      onSuccess: ({ value: pending }) =>
        h.section.class("stack").children(
          h.div
            .class("stack-tight")
            .children(
              back,
              h.h1.children("Invites"),
              h.p
                .class("muted")
                .children(
                  "Invite someone by email with a Role. They join when they sign in with that email. An Invite works for 7 days."
                )
            ),
          h.form
            .class("card stack")
            .attr("novalidate", "")
            .on("submit", Message.PressedInvite(), { preventDefault: true })
            .children(
              h.h2.children("Invite someone"),
              h.div.class("field").children(
                h.label
                  .class("field-label")
                  .attr("for", "invite-email")
                  .children("Email"),
                h.input
                  .class("input")
                  .attrs({
                    id: "invite-email",
                    type: "email",
                    autocomplete: "off",
                    inputmode: "email",
                    "aria-invalid": model.emailInvalid ? "true" : undefined,
                    "aria-describedby": model.emailInvalid
                      ? EMAIL_ERROR_ID
                      : undefined,
                  })
                  .value(model.email)
                  .on("input", ({ value }) => Message.UpdatedEmail({ value })),
                model.emailInvalid
                  ? h.p
                      .class("field-error")
                      .attrs({ id: EMAIL_ERROR_ID, role: "alert" })
                      .children(
                        "Enter an email address, like budi@example.com."
                      )
                  : null
              ),
              h.div.class("field").children(
                h.label
                  .class("field-label")
                  .attr("for", "invite-role")
                  .children("Role"),
                h.select
                  .class("input")
                  .attr("id", "invite-role")
                  .value(model.roleId)
                  .on("change", ({ value }) => Message.ChangedRole({ value }))
                  .children(
                    ...pending.roles.map((role) =>
                      h.option.attr("value", role.id).children(role.name)
                    )
                  ),
                // Only for a Member who can change Roles. The VenueObject checks again.
                Option.exists(
                  AsyncResult.value(h.queries.venue),
                  canManageRoles
                )
                  ? h.p
                      .class("field-hint")
                      .children(
                        "Need a different Role? ",
                        h.a
                          .attr("href", `${venueHref}/roles`)
                          .children("Make or edit Roles")
                      )
                  : null
              ),
              model.problem === null
                ? null
                : h.p
                    .class("alert")
                    .attr("role", "alert")
                    .children(sendProblemText[model.problem]),
              h.button
                .class("button button-primary button-large")
                .attr("type", "submit")
                .children(model.status === "sending" ? "Inviting…" : "Invite")
            ),
          model.sent === null
            ? null
            : h.div
                .class("card stack")
                .attr("role", "status")
                .children(
                  h.h2.children(`Invite for ${model.sent.to}`),
                  h.p
                    .class(model.sent.email === "sent" ? "notice" : "alert")
                    .children(emailText[model.sent.email]),
                  h.div.class("field").children(
                    h.label
                      .class("field-label")
                      .attr("for", "invite-link")
                      .children("Invite link"),
                    h.div.class("input-with-button").children(
                      h.input
                        .class("input")
                        .attrs({
                          id: "invite-link",
                          type: "text",
                          readonly: "",
                        })
                        .value(model.sent.link),
                      h.button
                        .class("button button-quiet")
                        .attr("type", "button")
                        .on("click", Message.PressedCopy())
                        .children(
                          model.copied === true ? "Copied" : "Copy link"
                        )
                    )
                  ),
                  model.copied === false
                    ? h.p
                        .class("field-error")
                        .children(
                          "Your browser didn’t allow copying. Select the link and copy it yourself."
                        )
                    : h.p
                        .class("field-hint")
                        .children(
                          `This is the only time Qulo shows this link. Only someone who signs in as ${model.sent.to} can use it.`
                        )
                ),
          h.div
            .class("stack")
            .children(
              h.h2.children("Pending Invites"),
              model.revokeFailed
                ? h.p
                    .class("alert")
                    .attr("role", "alert")
                    .children(
                      "We couldn’t revoke the Invite. It may have been used already. Reload the page and try again."
                    )
                : null,
              pending.invites.length === 0
                ? h.p.class("muted").children("No pending Invites.")
                : h.ul
                    .class("invite-list")
                    .children(
                      ...pending.invites.map((invite) =>
                        pendingRow(invite, pending.timeZone)
                      )
                    )
            )
        ),
    });
  },
});

export const VenueInvitesPage = VenueInvitesPageNoDeps.pipe(
  Component.provide(ListInvites.layer),
  Component.provide(GetVenue.layer),
  Component.provide(SendInvite.layer),
  Component.provide(RevokeInvite.layer),
  Component.provide(CopyText.layer)
);
