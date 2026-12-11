import type { PendingInvites } from "@qulo/api";
import {
  AlreadyOwnsAVenue,
  Api,
  CurrentUser,
  InviteConflict,
  InviteInvalid,
  NotAllowed,
  RoleNotFound,
  VenueNotFound,
} from "@qulo/api";
import type {
  Decision,
  Invite,
  InviteId,
  InvitePreview,
  Membership,
  Permission,
  UserId,
  Venue,
  VenueSettings,
} from "@qulo/domain";
import {
  actorOfMembership,
  can,
  CorrelationId,
  InviteProblem,
  VenueId,
} from "@qulo/domain";
import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import type { Digest } from "effect/crypto";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { hashToken, randomToken } from "../auth/tokens.ts";
import type { CommandRefused } from "./commands.ts";
import { ChangeSettings, CreateVenue, ReadSettings } from "./commands.ts";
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
import * as Memberships from "./memberships.ts";

/**
 * Sends Commands to a Venue's VenueObject. The Worker forwards every Venue
 * write here and never writes Venue state itself (ADR 0002).
 */
export class VenueCommands extends Context.Service<
  VenueCommands,
  {
    readonly createVenue: (command: CreateVenue) => Effect.Effect<Venue>;
    readonly getSettings: (
      request: ReadSettings
    ) => Effect.Effect<VenueSettings, CommandRefused>;
    readonly changeSettings: (
      command: ChangeSettings
    ) => Effect.Effect<VenueSettings, CommandRefused>;
    readonly inviteMember: (
      command: InviteMember
    ) => Effect.Effect<Invite, CommandRefused | InviteRejected>;
    readonly listInvites: (
      request: ListInvites
    ) => Effect.Effect<
      typeof PendingInvites.Type,
      CommandRefused | InviteRejected
    >;
    readonly revokeInvite: (
      command: RevokeInvite
    ) => Effect.Effect<InviteId, CommandRefused | InviteRejected>;
    readonly previewInvite: (
      request: PreviewInvite
    ) => Effect.Effect<InvitePreview, CommandRefused | InviteRejected>;
    readonly acceptInvite: (
      command: AcceptInvite
    ) => Effect.Effect<Membership, CommandRefused | InviteRejected>;
  }
>()("api/venue/VenueCommands") {}

/** The VenueObject's refusal, as the API answers it: 403 with the reason. */
const notAllowed = (refused: CommandRefused) =>
  Effect.fail(
    new NotAllowed({ reason: refused.reason, permission: refused.permission })
  );

/** Checks `can()` in the Worker too, before the VenueObject checks it again. */
const allowedOrNotAllowed = (decision: Decision) =>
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

const handlers = HttpApiBuilder.group(
  Api,
  "venues",
  Effect.fnUntraced(function* (group) {
    const commands = yield* VenueCommands;
    const memberships = yield* Memberships.Memberships;
    const directory = yield* InviteDirectory.InviteDirectory;
    const inviteMail = yield* InviteMail.InviteMail;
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
          .pipe(Effect.catchTag("CommandRefused", notAllowed));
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
          .pipe(Effect.catchTag("CommandRefused", notAllowed));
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
              invitedUserId: yield* directory.userForEmail(payload.email),
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              InviteRejected: inviteNotSent,
            })
          );

        const link = inviteMail.linkFor(token);

        const email = yield* inviteMail.send({
          to: invite.email,
          link,
          venueName: membership.venue.name,
          roleName: invite.role.name,
          invitedBy: user,
        });

        yield* Effect.annotateLogsScoped({ invite_email: email });

        return { invite, link, email };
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
              InviteRejected: inviteInvalid,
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
              InviteRejected: inviteInvalid,
            })
          );
      }, Effect.scoped),
    });
  })
);

/**
 * The `venues` and `invites` endpoints. Needs VenueCommands, the Mailer, a
 * SQL client on D1, SecureRandom and Digest.
 */
export const layer = (options: InviteMail.InviteMailOptions) =>
  Layer.merge(handlers, invitesHandlers).pipe(
    Layer.provide(InviteMail.layer(options)),
    Layer.provide(Memberships.layer),
    Layer.provideMerge(InviteDirectory.layer),
    Layer.provideMerge(ExplainInvalidRequest.layer)
  );
