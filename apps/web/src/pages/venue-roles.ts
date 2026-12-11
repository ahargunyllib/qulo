import type { Actor, Membership, RoleSummary } from "@qulo/domain";
import {
  actorOfMembership,
  can,
  canManageMembers,
  ownerRoleId,
  Permission,
  permissionDescriptions,
  permissions,
  RoleId,
  RoleNameInput,
  VenueId,
} from "@qulo/domain";
import { Match, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import {
  DeleteRole,
  EditRole,
  GetVenue,
  ListRoles,
  MakeRole,
} from "../api/venues.ts";

const decodeName = Schema.decodeUnknownOption(RoleNameInput);

/** The Permissions in groups, in the order a hall's work goes. */
const permissionGroups: readonly {
  readonly title: string;
  readonly permissions: readonly Permission[];
}[] = [
  {
    title: "Venue and people",
    permissions: [
      "manage-settings",
      "manage-roles",
      "invite-members",
      "manage-members",
    ],
  },
  {
    title: "Setup",
    permissions: [
      "manage-tables",
      "manage-rates",
      "manage-menu",
      "set-menu-availability",
    ],
  },
  {
    title: "Floor",
    permissions: [
      "reserve-tables",
      "start-sessions",
      "move-sessions",
      "stop-sessions",
      "override-session-times",
    ],
  },
  {
    title: "Orders",
    permissions: ["add-orders", "void-orders", "override-orders"],
  },
  {
    title: "Checkout",
    permissions: [
      "apply-discounts",
      "override-lines",
      "record-payments",
      "record-balances-owed",
      "collect-balances-owed",
      "record-write-offs",
      "correct-bills",
    ],
  },
  {
    title: "Reports",
    permissions: ["view-today-report", "view-all-reports"],
  },
];

/** Why a Role wasn't saved. */
const SaveProblem = Schema.Literals([
  "name-taken",
  "not-own-role",
  "grants-more-than-held",
  "owner-role-is-fixed",
  "role-not-found",
  "not-allowed",
  "invalid",
  "failed",
]);

type SaveProblem = typeof SaveProblem.Type;

const saveProblemText: Record<SaveProblem, string> = {
  "name-taken": "Another Role already has this name. Pick another name.",
  "not-own-role": "You hold this Role, so you can’t change it.",
  "grants-more-than-held":
    "This Role would hold a Permission your own Role doesn’t. Untick it, or ask your Venue’s Owner.",
  "owner-role-is-fixed": "The Owner Role can’t be changed.",
  "role-not-found":
    "This Role no longer exists. Someone may have deleted it. Reload the page.",
  "not-allowed": "Your Role can’t make or edit Roles.",
  invalid: "Check the name and the Permissions, then save again.",
  failed:
    "We couldn’t save the Role. Check your internet connection and try again.",
};

/** Why a Role wasn't deleted: who still holds it, or what went wrong. */
const DeleteProblem = Schema.Union([
  Schema.TaggedStruct("Held", {
    roleId: Schema.String,
    members: Schema.Number,
    invites: Schema.Number,
  }),
  Schema.TaggedStruct("Failed", {
    roleId: Schema.String,
    text: Schema.String,
  }),
]);

type DeleteProblem = typeof DeleteProblem.Type;

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** "2 Members and 1 pending Invite", or "No Members". */
const holdersText = (members: number, invites: number) => {
  const parts = [
    members > 0 ? plural(members, "Member", "Members") : undefined,
    invites > 0
      ? plural(invites, "pending Invite", "pending Invites")
      : undefined,
  ].filter((part) => part !== undefined);

  return parts.length === 0 ? "No Members" : parts.join(" and ");
};

const heldText = (name: string, members: number, invites: number) => {
  const steps = [
    members > 0
      ? `move ${members === 1 ? "the Member" : "the Members"} to another Role`
      : undefined,
    invites > 0
      ? `revoke ${invites === 1 ? "the pending Invite" : "the pending Invites"}`
      : undefined,
  ].filter((step) => step !== undefined);

  return `${holdersText(members, invites)} still ${
    members + invites === 1 ? "holds" : "hold"
  } ${name}. To delete it, first ${steps.join(" and ")}.`;
};

/** A Role being made (no `roleId`) or edited. */
const Draft = Schema.Struct({
  roleId: Schema.NullOr(Schema.String),
  name: Schema.String,
  permissions: Schema.Array(Permission),
});

type Draft = typeof Draft.Type;

export const VenueRolesMessage = UiSchema.TaggedEnum({
  PressedMake: {},
  PressedEdit: {
    roleId: Schema.String,
    name: Schema.String,
    permissions: Schema.Array(Permission),
  },
  PressedCancel: {},
  ChangedName: { value: Schema.String },
  ToggledPermission: { permission: Permission, on: Schema.Boolean },
  PressedSave: {},
  Saved: { name: Schema.String },
  NotSaved: { problem: SaveProblem },
  PressedDelete: { roleId: Schema.String },
  PressedKeep: {},
  ToggledPermissions: { roleId: Schema.String, open: Schema.Boolean },
  ConfirmedDelete: { roleId: Schema.String, name: Schema.String },
  Deleted: { name: Schema.String },
  NotDeleted: { problem: DeleteProblem },
});

const Message = VenueRolesMessage;

const NAME_ERROR_ID = "role-name-error";

/** Whether the actor may put this Permission in a Role, per `can()`. */
const mayGrant = (actor: Actor, permission: Permission) =>
  can(
    actor,
    {
      _tag: "SaveRole",
      role: { permissions: new Set([permission]) },
      isOwnerRole: false,
      isOwnRole: false,
    },
    { demo: false }
  ).allowed;

/** The `can()` decision for saving this Role as it is now. */
const editDecision = (
  actor: Actor,
  membership: Membership,
  role: RoleSummary
) =>
  can(
    actor,
    {
      _tag: "SaveRole",
      role: { permissions: new Set(role.permissions) },
      isOwnerRole: role.id === ownerRoleId,
      isOwnRole: membership.role.id === role.id,
    },
    { demo: false }
  );

/**
 * The Venue's Roles, for a Member whose Role can make them: each Role's
 * Permissions in plain words and who holds it. Make, edit and delete Roles.
 * The Owner Role is listed but fixed.
 */
export const VenueRolesPageNoDeps = Html.component({
  name: "VenueRolesPage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({
    draft: Schema.NullOr(Draft),
    nameInvalid: Schema.Boolean,
    saving: Schema.Boolean,
    problem: Schema.NullOr(SaveProblem),
    confirming: Schema.NullOr(Schema.String),
    deleting: Schema.NullOr(Schema.String),
    deleteProblem: Schema.NullOr(DeleteProblem),
    notice: Schema.NullOr(Schema.String),
    /** Permission lists the person opened or closed, by Role id. */
    shown: Schema.Record(Schema.String, Schema.Boolean),
  }),
  message: VenueRolesMessage,
  queries: {
    roles: {
      query: ListRoles,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
    venue: {
      query: GetVenue,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({
    draft: null,
    nameInvalid: false,
    saving: false,
    problem: null,
    confirming: null,
    deleting: null,
    deleteProblem: null,
    notice: null,
    shown: {},
  }),
  update: {
    PressedMake: ($) =>
      $.evolve({
        draft: { roleId: null, name: "", permissions: [] },
        nameInvalid: false,
        problem: null,
        confirming: null,
        deleteProblem: null,
        notice: null,
      }),
    PressedEdit: ($, role) =>
      $.evolve({
        draft: role,
        nameInvalid: false,
        problem: null,
        confirming: null,
        deleteProblem: null,
        notice: null,
      }),
    PressedCancel: ($) => $.evolve({ draft: null, problem: null }),
    ChangedName: ($, { value }) =>
      $.model.draft === null
        ? $.model
        : $.evolve({
            draft: { ...$.model.draft, name: value },
            nameInvalid: false,
            problem: null,
          }),
    ToggledPermission: ($, { permission, on }) => {
      const { draft } = $.model;

      if (draft === null) {
        return $.model;
      }

      const others = draft.permissions.filter((held) => held !== permission);

      return $.evolve({
        draft: {
          ...draft,
          permissions: on ? [...others, permission] : others,
        },
        problem: null,
      });
    },
    PressedSave: ($) => {
      const { draft } = $.model;

      if (draft === null || $.model.saving) {
        return $.model;
      }

      const venueId = VenueId.make($.props.venueId);

      return Option.match(decodeName(draft.name), {
        onNone: () => $.evolve({ nameInvalid: true }),
        onSome: (name) => {
          const payload = { name, permissions: draft.permissions };

          const saved = Command.match({
            onSuccess: (role: { readonly name: string }) =>
              Message.Saved({ name: role.name }),
            onFailure: (failure: {
              readonly _tag: string;
              readonly reason?: string;
            }) =>
              Message.NotSaved({
                problem: Match.value(failure._tag).pipe(
                  Match.withReturnType<SaveProblem>(),
                  Match.when("RoleNameTaken", () => "name-taken"),
                  Match.when("RoleNotFound", () => "role-not-found"),
                  Match.when("InvalidRequest", () => "invalid"),
                  Match.when("NotAllowed", () =>
                    Option.getOrElse(
                      Schema.decodeUnknownOption(SaveProblem)(failure.reason),
                      (): SaveProblem => "not-allowed"
                    )
                  ),
                  Match.orElse(() => "failed")
                ),
              }),
          });

          return $.evolve({ saving: true, problem: null }).run(
            draft.roleId === null
              ? MakeRole.make({ params: { venueId }, payload }).pipe(saved)
              : EditRole.make({
                  params: { venueId, roleId: RoleId.make(draft.roleId) },
                  payload,
                }).pipe(saved)
          );
        },
      });
    },
    Saved: ($, { name }) =>
      $.evolve({ saving: false, draft: null, notice: `Saved ${name}.` }),
    NotSaved: ($, { problem }) => $.evolve({ saving: false, problem }),
    PressedDelete: ($, { roleId }) =>
      $.evolve({
        confirming: roleId,
        deleteProblem: null,
        notice: null,
        draft: null,
      }),
    PressedKeep: ($) => $.evolve({ confirming: null }),
    ConfirmedDelete: ($, { roleId, name }) =>
      $.model.deleting === null
        ? $.evolve({ deleting: roleId, deleteProblem: null }).run(
            DeleteRole.make({
              params: {
                venueId: VenueId.make($.props.venueId),
                roleId: RoleId.make(roleId),
              },
            }).pipe(
              Command.match({
                onSuccess: () => Message.Deleted({ name }),
                onFailure: (failure) =>
                  Message.NotDeleted({
                    problem:
                      failure._tag === "RoleInUse"
                        ? {
                            _tag: "Held",
                            roleId,
                            members: failure.members,
                            invites: failure.invites,
                          }
                        : {
                            _tag: "Failed",
                            roleId,
                            text:
                              failure._tag === "RoleNotFound"
                                ? "This Role no longer exists. Reload the page."
                                : "We couldn’t delete the Role. Check your internet connection and try again.",
                          },
                  }),
              })
            )
          )
        : $.model,
    Deleted: ($, { name }) =>
      $.evolve({
        deleting: null,
        confirming: null,
        notice: `Deleted ${name}.`,
      }),
    ToggledPermissions: ($, { roleId, open }) =>
      $.evolve({ shown: { ...$.model.shown, [roleId]: open } }),
    NotDeleted: ($, { problem }) =>
      $.evolve({ deleting: null, confirming: null, deleteProblem: problem }),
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
        h.h1.children("You can’t manage Roles"),
        h.p
          .class("muted")
          .children(
            "Your Role doesn’t include making or editing Roles. If a Role needs to change, ask your Venue’s Owner."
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
        "Qulo couldn’t load your Roles. Check your internet connection and reload the page."
      );

    const permissionList = (held: readonly Permission[]) =>
      h.ul
        .class("permission-list")
        .children(
          ...held.map((permission) =>
            h.li.children(permissionDescriptions[permission])
          )
        );

    const editor = (actor: Actor, draft: Draft) =>
      h.form
        .class("card stack")
        .attrs({
          novalidate: "",
          "aria-label": draft.roleId === null ? "New Role" : "Edit Role",
        })
        .on("submit", Message.PressedSave(), { preventDefault: true })
        .children(
          h.h2.children(draft.roleId === null ? "New Role" : "Edit Role"),
          h.div.class("field").children(
            h.label
              .class("field-label")
              .attr("for", "role-name")
              .children("Name"),
            h.input
              .class("input")
              .attrs({
                id: "role-name",
                type: "text",
                autocomplete: "off",
                maxlength: "40",
                "aria-invalid": model.nameInvalid ? "true" : undefined,
                "aria-describedby": model.nameInvalid
                  ? NAME_ERROR_ID
                  : undefined,
              })
              .value(draft.name)
              .on("input", ({ value }) => Message.ChangedName({ value })),
            model.nameInvalid
              ? h.p
                  .class("field-error")
                  .attrs({ id: NAME_ERROR_ID, role: "alert" })
                  .children(
                    "Give the Role a name of up to 40 characters, like Floor lead."
                  )
              : null
          ),
          h.fieldset
            .class("field choices")
            .attr("aria-describedby", "role-permissions-hint")
            .children(
              h.legend.class("field-label").children("Permissions"),
              h.p
                .class("field-hint")
                .attr("id", "role-permissions-hint")
                .children(
                  "Tick what Members with this Role may do. You can only give Permissions your own Role holds."
                ),
              ...permissionGroups.map((group) =>
                h.div.class("stack-tight").children(
                  h.h3.class("permission-group").children(group.title),
                  h.div.class("choice-list").children(
                    ...group.permissions.map((permission) => {
                      const grantable = mayGrant(actor, permission);
                      const id = `permission-${permission}`;

                      return h.label
                        .class("choice choice-wide")
                        .attr("for", id)
                        .children(
                          h.input
                            .attrs({
                              id,
                              type: "checkbox",
                              disabled: grantable ? undefined : "",
                              "aria-describedby": grantable
                                ? undefined
                                : `${id}-why`,
                            })
                            .checked(draft.permissions.includes(permission))
                            .on("change", ({ checked }) =>
                              Message.ToggledPermission({
                                permission,
                                on: checked,
                              })
                            ),
                          h.span
                            .class("stack-tight")
                            .children(
                              h.span.children(
                                permissionDescriptions[permission]
                              ),
                              grantable
                                ? null
                                : h.span
                                    .class("muted choice-note")
                                    .attr("id", `${id}-why`)
                                    .children(
                                      "Your Role doesn’t hold this, so you can’t give it."
                                    )
                            )
                        );
                    })
                  )
                )
              )
            ),
          model.problem === null
            ? null
            : h.p
                .class("alert")
                .attr("role", "alert")
                .children(saveProblemText[model.problem]),
          h.div.class("venue-actions").children(
            h.button
              .class("button button-primary")
              .attr("type", "submit")
              .children(model.saving ? "Saving…" : "Save Role"),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedCancel())
              .children("Cancel")
          )
        );

    // Members move to another Role on the Members page, if the actor may.
    const heldAlert = (
      membership: Membership,
      name: string,
      members: number,
      invites: number
    ) =>
      h.p
        .class("alert")
        .children(
          heldText(name, members, invites),
          members > 0 && canManageMembers(membership)
            ? h.span.children(
                " ",
                h.a
                  .attr("href", `${venueHref}/members`)
                  .children("Change their Role on the Members page")
              )
            : null
        );

    const deleteArea = (membership: Membership, role: RoleSummary) => {
      const problem = model.deleteProblem;

      if (problem !== null && problem.roleId === role.id) {
        return problem._tag === "Held"
          ? h.div
              .attr("role", "alert")
              .children(
                heldAlert(
                  membership,
                  role.name,
                  problem.members,
                  problem.invites
                )
              )
          : h.p.class("alert").attr("role", "alert").children(problem.text);
      }

      if (model.confirming !== role.id) {
        return null;
      }

      // The counts may be a minute old, so the VenueObject checks again.
      if (role.members + role.invites > 0) {
        return h.div
          .class("stack-tight")
          .attr("role", "alert")
          .children(
            heldAlert(membership, role.name, role.members, role.invites),
            h.div
              .class("venue-actions")
              .children(
                h.button
                  .class("button button-quiet")
                  .attr("type", "button")
                  .on("click", Message.PressedKeep())
                  .children("OK")
              )
          );
      }

      return h.div
        .class("stack-tight")
        .attr("role", "alert")
        .children(
          h.p.children(`Delete ${role.name}? This can’t be undone.`),
          h.div.class("venue-actions").children(
            h.button
              .class("button button-danger")
              .attr("type", "button")
              .on(
                "click",
                Message.ConfirmedDelete({ roleId: role.id, name: role.name })
              )
              .children(model.deleting === role.id ? "Deleting…" : "Delete"),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedKeep())
              .children("Keep it")
          )
        );
    };

    const roleCard = (
      actor: Actor,
      membership: Membership,
      role: RoleSummary
    ) => {
      const { draft } = model;

      if (draft !== null && draft.roleId === role.id) {
        return h.li.children(editor(actor, draft));
      }

      const isOwner = role.id === ownerRoleId;
      const holdsEvery = role.permissions.length === permissions.length;
      const edit = editDecision(actor, membership, role);

      // The Member holds their own Role, so they could never delete it.
      const deletable =
        membership.role.id !== role.id &&
        can(
          actor,
          { _tag: "DeleteRole", isOwnerRole: isOwner, holders: 0 },
          { demo: false }
        ).allowed;

      const why = Match.value(edit).pipe(
        Match.when({ allowed: true }, () => null),
        Match.when(
          { reason: "owner-role-is-fixed" },
          () => "Built in. It holds every Permission and can’t be changed."
        ),
        Match.when(
          { reason: "not-own-role" },
          () => "You hold this Role, so you can’t change it."
        ),
        Match.when(
          { reason: "grants-more-than-held" },
          () =>
            "It holds Permissions your own Role doesn’t, so you can’t edit it."
        ),
        Match.orElse(() => null)
      );

      return h.li.class("card stack role-card").children(
        h.div.class("role-heading").children(
          h.div
            .class("stack-tight")
            .children(
              h.h2.class("role-name").children(role.name),
              h.span
                .class("muted")
                .children(holdersText(role.members, role.invites))
            ),
          h.div.class("venue-actions").children(
            edit.allowed
              ? h.button
                  .class("button button-quiet")
                  .attrs({
                    type: "button",
                    "aria-label": `Edit ${role.name}`,
                  })
                  .on(
                    "click",
                    Message.PressedEdit({
                      roleId: role.id,
                      name: role.name,
                      permissions: role.permissions,
                    })
                  )
                  .children("Edit")
              : null,
            deletable && model.confirming !== role.id
              ? h.button
                  .class("button button-quiet")
                  .attrs({
                    type: "button",
                    "aria-label": `Delete ${role.name}`,
                  })
                  .on("click", Message.PressedDelete({ roleId: role.id }))
                  .children("Delete")
              : null
          )
        ),
        why === null ? null : h.p.class("muted").children(why),
        deleteArea(membership, role),
        h.details
          .class("role-permissions")
          // A Role with every Permission starts closed: its list is long.
          .open(model.shown[role.id] ?? !holdsEvery)
          .on("toggle", ({ open }) =>
            Message.ToggledPermissions({ roleId: role.id, open })
          )
          .children(
            h.summary.children(
              holdsEvery
                ? "Every Permission"
                : plural(role.permissions.length, "Permission", "Permissions")
            ),
            role.permissions.length === 0
              ? h.p.class("muted").children("This Role can’t do anything yet.")
              : permissionList(role.permissions)
          )
      );
    };

    return AsyncResult.match(
      AsyncResult.all({ roles: h.queries.roles, venue: h.queries.venue }),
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
        onSuccess: ({ value: { roles, venue } }) => {
          const actor = actorOfMembership(venue);
          const { draft } = model;

          return h.section
            .class("stack")
            .children(
              h.div
                .class("stack-tight")
                .children(
                  back,
                  h.h1.children("Roles"),
                  h.p
                    .class("muted")
                    .children(
                      "A Role is a set of Permissions. Each Member holds one Role. A change to a Role applies to its Members from their next action."
                    )
                ),
              model.notice === null
                ? null
                : h.p
                    .class("notice")
                    .attr("role", "status")
                    .children(model.notice),
              draft !== null && draft.roleId === null
                ? editor(actor, draft)
                : h.div.children(
                    h.button
                      .class("button button-primary")
                      .attr("type", "button")
                      .on("click", Message.PressedMake())
                      .children("Make a Role")
                  ),
              h.ul
                .class("role-list")
                .children(...roles.map((role) => roleCard(actor, venue, role)))
            );
        },
      }
    );
  },
});

export const VenueRolesPage = VenueRolesPageNoDeps.pipe(
  Component.provide(ListRoles.layer),
  Component.provide(GetVenue.layer),
  Component.provide(MakeRole.layer),
  Component.provide(EditRole.layer),
  Component.provide(DeleteRole.layer)
);
