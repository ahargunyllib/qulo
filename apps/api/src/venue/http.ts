import type { PendingInvites } from "@qulo/api";
import {
  AlreadyOwnsAVenue,
  Api,
  CurrentUser,
  InviteConflict,
  InviteInvalid,
  MemberNotFound,
  NotAllowed,
  RoleInUse,
  RoleNameTaken,
  RoleNotFound,
  VenueNameMismatch,
  VenueNotFound,
} from "@qulo/api";
import type {
  Decision,
  Invite,
  InviteId,
  InvitePreview,
  Membership,
  Permission,
  Role,
  RoleId,
  RoleSummary,
  UserId,
  Venue,
  VenueSettings,
} from "@qulo/domain";
import {
  actorOfMembership,
  can,
  CorrelationId,
  InviteProblem,
  MemberSummary,
  orderedPermissions,
  ownerRoleId,
  seeMembers,
  seeRoles,
  VenueId,
} from "@qulo/domain";
import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import type { Digest } from "effect/crypto";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { hashToken, randomToken } from "../auth/tokens.ts";
import type { CommandRefused, VenueGone } from "./commands.ts";
import { ChangeSettings, CreateVenue, ReadSettings } from "./commands.ts";
import type { WrongVenueName } from "./delete-venue.ts";
import { DeleteVenue } from "./delete-venue.ts";
import type { DemoVenueSeeded, CreateDemoVenue } from "./demo-commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import type { InviteRejected } from "./invite-commands.ts";
import {
  AcceptInvite,
  InviteMember,
  ListInvites,
  PreviewInvite,
  RevokeInvite,
} from "./invite-commands.ts";
import * as InviteDirectory from "./invite-directory.ts";
import * as InviteMail from "./invite-mail.ts";
import { InviteSeal } from "./invite-seal.ts";
import type { MemberRejected, MembersOfVenue } from "./member-commands.ts";
import {
  ChangeMemberRole,
  HandOverOwner,
  LeaveVenue,
  ListMembers,
  RemoveMember,
} from "./member-commands.ts";
import * as Memberships from "./memberships.ts";
import type {
  RoleInUse as RoleStillHeld,
  RoleRejected,
} from "./role-commands.ts";
import { DeleteRole, ListRoles, SaveRole } from "./role-commands.ts";

/**
 * Sends Commands to a Venue's VenueObject. The Worker forwards every Venue
 * write here and never writes Venue state itself (ADR 0002).
 */
export class VenueCommands extends Context.Service<
  VenueCommands,
  {
    readonly createVenue: (command: CreateVenue) => Effect.Effect<Venue>;
    /** Never refused, so any failure is a bug or an outage. */
    readonly createDemoVenue: (
      command: CreateDemoVenue
    ) => Effect.Effect<DemoVenueSeeded>;
    readonly getSettings: (
      request: ReadSettings
    ) => Effect.Effect<VenueSettings, CommandRefused | VenueGone>;
    readonly changeSettings: (
      command: ChangeSettings
    ) => Effect.Effect<VenueSettings, CommandRefused | VenueGone>;
    readonly inviteMember: (
      command: InviteMember
    ) => Effect.Effect<Invite, CommandRefused | VenueGone | InviteRejected>;
    readonly listInvites: (
      request: ListInvites
    ) => Effect.Effect<
      typeof PendingInvites.Type,
      CommandRefused | VenueGone | InviteRejected
    >;
    readonly revokeInvite: (
      command: RevokeInvite
    ) => Effect.Effect<InviteId, CommandRefused | VenueGone | InviteRejected>;
    readonly previewInvite: (
      request: PreviewInvite
    ) => Effect.Effect<
      InvitePreview,
      CommandRefused | VenueGone | InviteRejected
    >;
    readonly acceptInvite: (
      command: AcceptInvite
    ) => Effect.Effect<Membership, CommandRefused | VenueGone | InviteRejected>;
    readonly listRoles: (
      request: ListRoles
    ) => Effect.Effect<
      readonly RoleSummary[],
      CommandRefused | VenueGone | RoleRejected | RoleStillHeld
    >;
    readonly saveRole: (
      command: SaveRole
    ) => Effect.Effect<
      Role,
      CommandRefused | VenueGone | RoleRejected | RoleStillHeld
    >;
    readonly deleteRole: (
      command: DeleteRole
    ) => Effect.Effect<
      RoleId,
      CommandRefused | VenueGone | RoleRejected | RoleStillHeld
    >;
    readonly listMembers: (
      request: ListMembers
    ) => Effect.Effect<
      typeof MembersOfVenue.Type,
      CommandRefused | VenueGone | MemberRejected
    >;
    readonly changeMemberRole: (
      command: ChangeMemberRole
    ) => Effect.Effect<UserId, CommandRefused | VenueGone | MemberRejected>;
    readonly removeMember: (
      command: RemoveMember
    ) => Effect.Effect<UserId, CommandRefused | VenueGone | MemberRejected>;
    readonly leaveVenue: (
      command: LeaveVenue
    ) => Effect.Effect<UserId, CommandRefused | VenueGone | MemberRejected>;
    readonly deleteVenue: (
      command: DeleteVenue
    ) => Effect.Effect<VenueId, CommandRefused | VenueGone | WrongVenueName>;
    readonly handOverOwner: (
      command: HandOverOwner
    ) => Effect.Effect<UserId, CommandRefused | VenueGone | MemberRejected>;
  }
>()("api/venue/VenueCommands") {}

/** The VenueObject's refusal, as the API answers it: 403 with the reason. */
export const notAllowed = (refused: CommandRefused) =>
  Effect.fail(
    new NotAllowed({ reason: refused.reason, permission: refused.permission })
  );

/**
 * The VenueObject says the Venue was deleted, while D1 still listed it: the
 * same 404 as a Venue that doesn't exist.
 */
export const venueGone = (_gone: VenueGone) => Effect.fail(new VenueNotFound());

/** Checks `can()` in the Worker too, before the VenueObject checks it again. */
export const allowedOrNotAllowed = (decision: Decision) =>
  decision.allowed
    ? Effect.void
    : Effect.fail(
        new NotAllowed({
          reason: decision.reason,
          permission:
            decision.reason === "missing-permission"
              ? Option.some(decision.permission)
              : Option.none(),
        })
      );

const isInviteProblem = Schema.is(InviteProblem);

const unknownInvite = new InviteInvalid({ problem: "unknown" });

/**
 * The VenueObject's word on an Invite's link, as the API answers it: 400 with
 * the problem. Any other rejection can't happen here, so it is a bug.
 */
const inviteInvalid = (rejected: InviteRejected) =>
  isInviteProblem(rejected.problem)
    ? Effect.fail(new InviteInvalid({ problem: rejected.problem }))
    : Effect.die(rejected);

/** Why a new Invite was refused, as the API answers it. */
const inviteNotSent = (rejected: InviteRejected) => {
  if (rejected.problem === "role-not-found") {
    return Effect.fail(new RoleNotFound());
  }

  if (
    rejected.problem === "already-invited" ||
    rejected.problem === "already-a-member"
  ) {
    return Effect.fail(new InviteConflict({ reason: rejected.problem }));
  }

  // A new Invite has no link yet, so the problems of a link can't happen.
  return Effect.die(rejected);
};

/** Why the VenueObject refused to save or delete a Role, as the API answers it. */
const roleRejected = (rejected: RoleRejected) =>
  Effect.fail(
    rejected.problem === "name-taken" ? new RoleNameTaken() : new RoleNotFound()
  );

/** Why the VenueObject couldn't find the Member or Role, as the API answers it. */
const memberRejected = (rejected: MemberRejected) =>
  Effect.fail(
    rejected.problem === "member-not-found"
      ? new MemberNotFound()
      : new RoleNotFound()
  );

const roleInUse = (held: RoleStillHeld) =>
  Effect.fail(new RoleInUse({ members: held.members, invites: held.invites }));

const handlers = HttpApiBuilder.group(
  Api,
  "venues",
  Effect.fnUntraced(function* (group) {
    const commands = yield* VenueCommands;
    const memberships = yield* Memberships.Memberships;
    const directory = yield* InviteDirectory.InviteDirectory;
    const inviteMail = yield* InviteMail.InviteMail;
    const seal = yield* InviteSeal;
    const random = yield* SecureRandom.SecureRandom;

    const tokens = yield* Effect.context<
      SecureRandom.SecureRandom | Digest.Digest
    >();

    /**
     * The Venue, if the User is its Member in D1. A non-Member gets the same
     * 404 as a Venue that doesn't exist. The VenueObject checks the Member's
     * Permission again from its own tables.
     */
    const memberVenue = Effect.fn("api.venues.memberVenue")(function* (input: {
      readonly userId: UserId;
      readonly venueId: VenueId;
    }) {
      const found = yield* memberships.find(input);

      yield* Effect.annotateLogsScoped({ venue_id: input.venueId });

      return yield* Option.match(found, {
        onNone: () => new VenueNotFound(),
        onSome: (membership) => Effect.succeed(membership.venue),
      });
    });

    /** Like `memberVenue`, with the Member's Role and Permissions. */
    const membershipIn = Effect.fn("api.venues.membershipIn")(
      function* (input: {
        readonly userId: UserId;
        readonly venueId: VenueId;
      }) {
        const found = yield* memberships.find(input);

        yield* Effect.annotateLogsScoped({ venue_id: input.venueId });

        return yield* Option.match(found, {
          onNone: () => new VenueNotFound(),
          onSome: Effect.succeed,
        });
      }
    );

    /** `can()` on invites, from D1's copy of the Member's Role. */
    const checkInvites = Effect.fn("api.venues.checkInvites")(function* (
      membership: Membership,
      action:
        | { readonly _tag: "RevokeInvite" }
        | {
            readonly _tag: "InviteMember";
            readonly role: { readonly permissions: ReadonlySet<Permission> };
          }
    ) {
      const facts = yield* memberships.venueFacts(membership.venue.id);

      yield* allowedOrNotAllowed(
        can(actorOfMembership(membership), action, facts)
      );
    });

    /** `can()` for a Member, from D1's copy of their Role. */
    const check = Effect.fn("api.venues.check")(function* (
      membership: Membership,
      action: Parameters<typeof can>[1]
    ) {
      const facts = yield* memberships.venueFacts(membership.venue.id);

      return can(actorOfMembership(membership), action, facts);
    });

    /**
     * Who another User is to the actor in this Venue, from D1's copy, for
     * `can()`. A User D1 doesn't list is neither the actor nor the Owner, and
     * the VenueObject finds them, or refuses, from its own tables.
     */
    const targetIn = Effect.fn("api.venues.targetIn")(function* (
      membership: Membership,
      actorId: UserId,
      userId: UserId
    ) {
      const found = yield* memberships.find({
        userId,
        venueId: membership.venue.id,
      });

      return {
        isSelf: userId === actorId,
        isOwner: Option.exists(found, (them) => them.role.id === ownerRoleId),
      };
    });

    /** A new correlation id for a Command, in the request's logs too. */
    const correlate = Effect.fn("api.venues.correlate")(function* () {
      const correlationId = CorrelationId.make(yield* random.uuidV4());

      yield* Effect.annotateLogsScoped({ correlation_id: correlationId });

      return correlationId;
    });

    /** Make a Role, or edit one, after `can()` agrees in the Worker. */
    const saveRole = Effect.fn("api.venues.saveRole")(function* (input: {
      readonly userId: UserId;
      readonly venueId: VenueId;
      readonly roleId: Option.Option<RoleId>;
      readonly name: Role["name"];
      readonly permissions: readonly Permission[];
    }) {
      const membership = yield* membershipIn(input);

      yield* allowedOrNotAllowed(
        yield* check(membership, {
          _tag: "SaveRole",
          role: { permissions: new Set(input.permissions) },
          isOwnerRole: Option.contains(input.roleId, ownerRoleId),
          isOwnRole: Option.contains(input.roleId, membership.role.id),
        })
      );

      const correlationId = CorrelationId.make(yield* random.uuidV4());

      yield* Effect.annotateLogsScoped({ correlation_id: correlationId });

      return yield* commands
        .saveRole(
          new SaveRole({
            venueId: membership.venue.id,
            actorId: input.userId,
            correlationId,
            roleId: input.roleId,
            name: input.name,
            permissions: orderedPermissions(input.permissions),
          })
        )
        .pipe(
          Effect.catchTags({
            CommandRefused: notAllowed,
            VenueGone: venueGone,
            RoleRejected: roleRejected,
            // Saving a Role never checks who holds it.
            RoleInUse: Effect.die,
          })
        );
    });

    return group.handleAll({
      create: Effect.fn("api.venues.create")(function* ({ payload }) {
        const { user } = yield* CurrentUser;
        const ownsAVenue = yield* memberships.ownsAVenue(user.id);

        const decision = can(
          { role: "user" },
          { _tag: "CreateVenue", ownsAVenue },
          { demo: false }
        );

        if (!decision.allowed) {
          return yield* new AlreadyOwnsAVenue();
        }

        const venueId = VenueId.make(yield* random.uuidV7());
        const correlationId = CorrelationId.make(yield* random.uuidV4());

        yield* Effect.annotateLogsScoped({
          venue_id: venueId,
          correlation_id: correlationId,
        });

        const venue = yield* commands.createVenue(
          new CreateVenue({
            venueId,
            actorId: user.id,
            correlationId,
            ownsAVenue,
            name: payload.name,
            settings: payload.settings,
            tableTypes: payload.tableTypes,
          })
        );

        return Memberships.ownerMembership(venue);
      }),
      list: Effect.fn("api.venues.list")(function* () {
        const { user } = yield* CurrentUser;

        return yield* memberships.list(user.id);
      }),
      get: Effect.fn("api.venues.get")(function* ({ params }) {
        const { user } = yield* CurrentUser;

        const found = yield* memberships.find({
          userId: user.id,
          venueId: params.venueId,
        });

        return yield* Option.match(found, {
          onNone: () => new VenueNotFound(),
          onSome: Effect.succeed,
        });
      }),
      delete: Effect.fn("api.venues.delete")(function* ({ params, payload }) {
        const { user } = yield* CurrentUser;

        const membership = yield* membershipIn({
          userId: user.id,
          venueId: params.venueId,
        });

        yield* allowedOrNotAllowed(
          yield* check(membership, { _tag: "DeleteVenue" })
        );

        // The VenueObject compares the typed name with its own copy.
        yield* commands
          .deleteVenue(
            new DeleteVenue({
              venueId: membership.venue.id,
              actorId: user.id,
              correlationId: yield* correlate(),
              typedName: payload.name,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              WrongVenueName: () => Effect.fail(new VenueNameMismatch()),
            })
          );
      }, Effect.scoped),
      getSettings: Effect.fn("api.venues.getSettings")(function* ({ params }) {
        const { user } = yield* CurrentUser;

        const venue = yield* memberVenue({
          userId: user.id,
          venueId: params.venueId,
        });

        return yield* commands
          .getSettings(
            new ReadSettings({ venueId: venue.id, actorId: user.id })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
            })
          );
      }, Effect.scoped),
      changeSettings: Effect.fn("api.venues.changeSettings")(function* ({
        params,
        payload,
      }) {
        const { user } = yield* CurrentUser;

        const venue = yield* memberVenue({
          userId: user.id,
          venueId: params.venueId,
        });

        const correlationId = CorrelationId.make(yield* random.uuidV4());

        yield* Effect.annotateLogsScoped({ correlation_id: correlationId });

        return yield* commands
          .changeSettings(
            new ChangeSettings({
              venueId: venue.id,
              actorId: user.id,
              correlationId,
              settings: payload,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
            })
          );
      }, Effect.scoped),
      listInvites: Effect.fn("api.venues.listInvites")(function* ({ params }) {
        const { user } = yield* CurrentUser;

        const membership = yield* membershipIn({
          userId: user.id,
          venueId: params.venueId,
        });

        // Seeing pending Invites goes with revoking them.
        yield* checkInvites(membership, { _tag: "RevokeInvite" });

        return yield* commands
          .listInvites(
            new ListInvites({
              venueId: membership.venue.id,
              actorId: user.id,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              InviteRejected: Effect.die,
            })
          );
      }, Effect.scoped),
      invite: Effect.fn("api.venues.invite")(function* ({ params, payload }) {
        const { user } = yield* CurrentUser;

        const membership = yield* membershipIn({
          userId: user.id,
          venueId: params.venueId,
        });

        // A Role D1 doesn't know yet grants nothing here. The VenueObject
        // finds it, or refuses it, from its own tables.
        const rolePermissions = yield* memberships.rolePermissions({
          venueId: membership.venue.id,
          roleId: payload.roleId,
        });

        yield* checkInvites(membership, {
          _tag: "InviteMember",
          role: {
            permissions: Option.getOrElse(
              rolePermissions,
              () => new Set<Permission>()
            ),
          },
        });

        const correlationId = CorrelationId.make(yield* random.uuidV4());
        const token = yield* Effect.provideContext(randomToken, tokens);

        const tokenHash = yield* Effect.provideContext(
          hashToken(token),
          tokens
        );

        // Only the `email` Handler can open it, to send the link.
        const sealedToken = yield* seal.seal(token, membership.venue.id);

        yield* Effect.annotateLogsScoped({ correlation_id: correlationId });

        const invite = yield* commands
          .inviteMember(
            new InviteMember({
              venueId: membership.venue.id,
              actorId: user.id,
              correlationId,
              email: payload.email,
              roleId: payload.roleId,
              tokenHash,
              sealedToken,
              invitedUserId: yield* directory.userForEmail(payload.email),
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              InviteRejected: inviteNotSent,
            })
          );

        // The `email` Handler sends it from `MemberInvited.v2`.
        const email = yield* inviteMail.outlook;

        yield* Effect.annotateLogsScoped({ invite_email: email });

        return { invite, link: inviteMail.linkFor(token), email };
      }, Effect.scoped),
      revokeInvite: Effect.fn("api.venues.revokeInvite")(function* ({
        params,
      }) {
        const { user } = yield* CurrentUser;

        const membership = yield* membershipIn({
          userId: user.id,
          venueId: params.venueId,
        });

        yield* checkInvites(membership, { _tag: "RevokeInvite" });

        const correlationId = CorrelationId.make(yield* random.uuidV4());

        yield* Effect.annotateLogsScoped({ correlation_id: correlationId });

        yield* commands
          .revokeInvite(
            new RevokeInvite({
              venueId: membership.venue.id,
              actorId: user.id,
              correlationId,
              inviteId: params.inviteId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              InviteRejected: inviteInvalid,
            })
          );
      }, Effect.scoped),
      listRoles: Effect.fn("api.venues.listRoles")(function* ({ params }) {
        const { user } = yield* CurrentUser;

        const membership = yield* membershipIn({
          userId: user.id,
          venueId: params.venueId,
        });

        // Seeing the Roles goes with making them.
        yield* allowedOrNotAllowed(yield* check(membership, seeRoles));

        return yield* commands
          .listRoles(
            new ListRoles({ venueId: membership.venue.id, actorId: user.id })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              RoleRejected: Effect.die,
              RoleInUse: Effect.die,
            })
          );
      }, Effect.scoped),
      makeRole: Effect.fn("api.venues.makeRole")(function* ({
        params,
        payload,
      }) {
        const { user } = yield* CurrentUser;

        return yield* saveRole({
          userId: user.id,
          venueId: params.venueId,
          roleId: Option.none(),
          ...payload,
        }).pipe(
          // A new Role has no id to miss.
          Effect.catchTag("RoleNotFound", Effect.die)
        );
      }, Effect.scoped),
      editRole: Effect.fn("api.venues.editRole")(function* ({
        params,
        payload,
      }) {
        const { user } = yield* CurrentUser;

        return yield* saveRole({
          userId: user.id,
          venueId: params.venueId,
          roleId: Option.some(params.roleId),
          ...payload,
        });
      }, Effect.scoped),
      deleteRole: Effect.fn("api.venues.deleteRole")(function* ({ params }) {
        const { user } = yield* CurrentUser;

        const membership = yield* membershipIn({
          userId: user.id,
          venueId: params.venueId,
        });

        const held = yield* memberships.roleHolders({
          venueId: membership.venue.id,
          roleId: params.roleId,
        });

        const decision = yield* check(membership, {
          _tag: "DeleteRole",
          isOwnerRole: params.roleId === ownerRoleId,
          holders: held.members + held.invites,
        });

        // Says who holds the Role, but only to a Member who may delete it.
        yield* !decision.allowed && decision.reason === "role-in-use"
          ? Effect.fail(new RoleInUse(held))
          : allowedOrNotAllowed(decision);

        const correlationId = CorrelationId.make(yield* random.uuidV4());

        yield* Effect.annotateLogsScoped({ correlation_id: correlationId });

        yield* commands
          .deleteRole(
            new DeleteRole({
              venueId: membership.venue.id,
              actorId: user.id,
              correlationId,
              roleId: params.roleId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              // Deleting never checks a name.
              RoleRejected: (rejected) =>
                rejected.problem === "role-not-found"
                  ? Effect.fail(new RoleNotFound())
                  : Effect.die(rejected),
              RoleInUse: roleInUse,
            })
          );
      }, Effect.scoped),
      listMembers: Effect.fn("api.venues.listMembers")(function* ({ params }) {
        const { user } = yield* CurrentUser;

        const membership = yield* membershipIn({
          userId: user.id,
          venueId: params.venueId,
        });

        // Seeing the Members goes with managing them.
        yield* allowedOrNotAllowed(yield* check(membership, seeMembers));

        const listed = yield* commands
          .listMembers(
            new ListMembers({ venueId: membership.venue.id, actorId: user.id })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              MemberRejected: Effect.die,
            })
          );

        const people = yield* memberships.people(
          listed.members.map((member) => member.userId)
        );

        const members = listed.members.flatMap((member) => {
          const person = people.get(member.userId);

          return person === undefined
            ? []
            : [new MemberSummary({ ...member, ...person })];
        });

        // Every Member has an account, so a missing one is a bug to look at.
        if (members.length < listed.members.length) {
          yield* Effect.logWarning("Some Members have no account in D1", {
            missing: listed.members.length - members.length,
          });
        }

        return { members, roles: listed.roles, timeZone: listed.timeZone };
      }, Effect.scoped),
      changeMemberRole: Effect.fn("api.venues.changeMemberRole")(function* ({
        params,
        payload,
      }) {
        const { user } = yield* CurrentUser;

        const membership = yield* membershipIn({
          userId: user.id,
          venueId: params.venueId,
        });

        // A Role D1 doesn't know grants nothing here. The VenueObject finds
        // it, or refuses it, from its own tables.
        const rolePermissions = yield* memberships.rolePermissions({
          venueId: membership.venue.id,
          roleId: payload.roleId,
        });

        yield* allowedOrNotAllowed(
          yield* check(membership, {
            _tag: "ChangeMemberRole",
            member: yield* targetIn(membership, user.id, params.userId),
            role: {
              permissions: Option.getOrElse(
                rolePermissions,
                () => new Set<Permission>()
              ),
            },
          })
        );

        yield* commands
          .changeMemberRole(
            new ChangeMemberRole({
              venueId: membership.venue.id,
              actorId: user.id,
              correlationId: yield* correlate(),
              userId: params.userId,
              roleId: payload.roleId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              MemberRejected: memberRejected,
            })
          );
      }, Effect.scoped),
      removeMember: Effect.fn("api.venues.removeMember")(function* ({
        params,
      }) {
        const { user } = yield* CurrentUser;

        const membership = yield* membershipIn({
          userId: user.id,
          venueId: params.venueId,
        });

        yield* allowedOrNotAllowed(
          yield* check(membership, {
            _tag: "RemoveMember",
            member: yield* targetIn(membership, user.id, params.userId),
          })
        );

        yield* commands
          .removeMember(
            new RemoveMember({
              venueId: membership.venue.id,
              actorId: user.id,
              correlationId: yield* correlate(),
              userId: params.userId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              // Removing names no Role.
              MemberRejected: (rejected) =>
                rejected.problem === "member-not-found"
                  ? Effect.fail(new MemberNotFound())
                  : Effect.die(rejected),
            })
          );
      }, Effect.scoped),
      leave: Effect.fn("api.venues.leave")(function* ({ params }) {
        const { user } = yield* CurrentUser;

        const membership = yield* membershipIn({
          userId: user.id,
          venueId: params.venueId,
        });

        yield* allowedOrNotAllowed(
          yield* check(membership, { _tag: "LeaveVenue" })
        );

        yield* commands
          .leaveVenue(
            new LeaveVenue({
              venueId: membership.venue.id,
              actorId: user.id,
              correlationId: yield* correlate(),
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              // D1 still listed the Member, but the VenueObject had removed them.
              MemberRejected: () => Effect.fail(new VenueNotFound()),
            })
          );
      }, Effect.scoped),
      handOverOwner: Effect.fn("api.venues.handOverOwner")(function* ({
        params,
        payload,
      }) {
        const { user } = yield* CurrentUser;

        const membership = yield* membershipIn({
          userId: user.id,
          venueId: params.venueId,
        });

        // One account owns one Venue, so the new Owner can't own another.
        const toOwnsAVenue = yield* memberships.ownsAVenue(payload.to);

        yield* allowedOrNotAllowed(
          yield* check(membership, {
            _tag: "HandOverOwner",
            to: yield* targetIn(membership, user.id, payload.to),
            toOwnsAVenue,
          })
        );

        yield* commands
          .handOverOwner(
            new HandOverOwner({
              venueId: membership.venue.id,
              actorId: user.id,
              correlationId: yield* correlate(),
              to: payload.to,
              keepRoleId: payload.keepRoleId,
              toOwnsAVenue,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              MemberRejected: memberRejected,
            })
          );
      }, Effect.scoped),
    });
  })
);

/**
 * The endpoints for the signed-in person who opened an Invite link. The token
 * finds the Venue in D1, and its VenueObject decides the rest from its own
 * tables.
 */
const invitesHandlers = HttpApiBuilder.group(
  Api,
  "invites",
  Effect.fnUntraced(function* (group) {
    const commands = yield* VenueCommands;
    const directory = yield* InviteDirectory.InviteDirectory;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Effect.context<Digest.Digest>();

    /** The Venue of the Invite with this token, and the token's hash. */
    const inviteOf = Effect.fn("api.invites.inviteOf")(function* (
      token: string
    ) {
      const tokenHash = yield* Effect.provideContext(
        hashToken(Redacted.make(token)),
        digest
      );

      const venueId = yield* directory.venueOfToken(tokenHash);

      if (Option.isNone(venueId)) {
        return yield* unknownInvite;
      }

      yield* Effect.annotateLogsScoped({ venue_id: venueId.value });

      return { venueId: venueId.value, tokenHash };
    });

    return group.handleAll({
      preview: Effect.fn("api.invites.preview")(function* ({ payload }) {
        const { user } = yield* CurrentUser;
        const { venueId, tokenHash } = yield* inviteOf(payload.token);

        return yield* commands
          .previewInvite(
            new PreviewInvite({
              venueId,
              actorId: user.id,
              email: user.email,
              tokenHash,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: Effect.die,
              VenueGone: () => Effect.fail(unknownInvite),
              InviteRejected: inviteInvalid,
            })
          );
      }, Effect.scoped),
      accept: Effect.fn("api.invites.accept")(function* ({ payload }) {
        const { user } = yield* CurrentUser;
        const { venueId, tokenHash } = yield* inviteOf(payload.token);
        const correlationId = CorrelationId.make(yield* random.uuidV4());

        yield* Effect.annotateLogsScoped({ correlation_id: correlationId });

        return yield* commands
          .acceptInvite(
            new AcceptInvite({
              venueId,
              actorId: user.id,
              correlationId,
              email: user.email,
              tokenHash,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: () => Effect.fail(unknownInvite),
              InviteRejected: inviteInvalid,
            })
          );
      }, Effect.scoped),
    });
  })
);

/**
 * The `venues` and `invites` endpoints. Needs VenueCommands, the Mailer,
 * the InviteSeal, a SQL client on D1, SecureRandom and Digest.
 */
export const layer = (options: InviteMail.InviteMailOptions) =>
  Layer.merge(handlers, invitesHandlers).pipe(
    Layer.provide(InviteMail.layer(options)),
    Layer.provide(Memberships.layer),
    Layer.provideMerge(InviteDirectory.layer),
    Layer.provideMerge(ExplainInvalidRequest.layer)
  );
