import { Record } from "effect";

import type { Permission } from "./permission.ts";

/**
 * Who is asking. The Owner holds every Permission. Any other Member holds
 * exactly the Permissions of their Role (ADR 0006). A signed-in User who
 * isn't a Member of the Venue, such as one creating it, holds none.
 */
export type Actor =
  | { readonly role: "owner" }
  | {
      readonly role: "member";
      readonly permissions: ReadonlySet<Permission>;
    }
  | { readonly role: "user" };

/** The facts about the Venue that every check may need. */
export interface VenueFacts {
  readonly demo: boolean;
}

/** A Member that an action changes or removes. */
export interface TargetMember {
  readonly isSelf: boolean;
  readonly isOwner: boolean;
}

/** A Role that an action grants, saves or deletes. */
export interface TargetRole {
  readonly permissions: ReadonlySet<Permission>;
}

interface BillState {
  readonly billPaid: boolean;
}

/**
 * Everything `can()` checks, keyed by action, with the state of the resource
 * each one needs. Each action is a Command, or a page the UI may show.
 */
interface Actions {
  /** `ownsAVenue`: the User already owns a Venue. One account has one Venue. */
  readonly CreateVenue: { readonly ownsAVenue: boolean };
  /**
   * A User deletes their own account. `ownsAVenue`: they own a Venue, so they
   * hand over the Owner Role or delete the Venue first.
   */
  readonly DeleteAccount: { readonly ownsAVenue: boolean };
  readonly DeleteVenue: object;
  /**
   * `toOwnsAVenue`: the Member who would take the Owner Role already owns
   * another Venue. One account owns one Venue, as for CreateVenue.
   */
  readonly HandOverOwner: {
    readonly to: TargetMember;
    readonly toOwnsAVenue: boolean;
  };
  readonly EditSettings: object;
  /**
   * Make or edit a Role. `isOwnRole`: the actor holds the Role being edited,
   * and nobody changes their own Role.
   */
  readonly SaveRole: {
    readonly role: TargetRole;
    readonly isOwnerRole: boolean;
    readonly isOwnRole: boolean;
  };
  /** `holders`: the Members and pending Invites that hold the Role. */
  readonly DeleteRole: {
    readonly isOwnerRole: boolean;
    readonly holders: number;
  };
  readonly InviteMember: { readonly role: TargetRole };
  readonly RevokeInvite: object;
  /**
   * A signed-in User accepts a pending Invite. `emailMatches`: the Invite is
   * for the User's own email.
   */
  readonly AcceptInvite: { readonly emailMatches: boolean };
  readonly ChangeMemberRole: {
    readonly member: TargetMember;
    readonly role: TargetRole;
  };
  readonly RemoveMember: { readonly member: TargetMember };
  /**
   * A Member leaves the Venue on their own. It is their own choice, so it
   * needs no Permission. The Owner hands over the Owner Role first.
   */
  readonly LeaveVenue: object;
  readonly ManageTables: object;
  readonly ManageRates: object;
  readonly ManageMenu: object;
  readonly SetMenuAvailability: object;
  /**
   * See the Menu: every active Menu category and Menu item. Any Member may,
   * since adding Orders needs it; it changes nothing.
   */
  readonly ViewMenu: object;
  readonly ReserveTable: object;
  /**
   * See the Board: every Table, its Table status and the Sessions awaiting
   * payment. Any Member may; it changes nothing.
   */
  readonly ViewBoard: object;
  readonly StartSession: object;
  readonly MoveSession: object;
  readonly StopSession: object;
  readonly OverrideSessionTimes: BillState;
  /** Start a Counter sale: a Bill for Orders with no Table or Session. */
  readonly StartCounterSale: object;
  /**
   * Cancel a Counter sale that has no Orders, or only voided ones. Whether
   * it has any is the VenueObject's check, not a Permission.
   */
  readonly CancelCounterSale: BillState;
  readonly AddOrder: BillState;
  readonly VoidOrder: BillState;
  readonly OverrideOrder: BillState;
  readonly ApplyDiscount: BillState;
  readonly OverrideLine: BillState;
  readonly RecordPayment: BillState;
  readonly RecordBalanceOwed: BillState;
  readonly RecordWriteOff: BillState;
  /**
   * Record a Payment for a Balance owed on a paid Bill. The Bill stays as it
   * was paid: the collection adds to its history.
   */
  readonly CollectBalanceOwed: object;
  /**
   * Give up what is left of a Balance owed, with a reason. Like a Write-off
   * at checkout, it needs `record-write-offs`, but on a paid Bill.
   */
  readonly WriteOffBalanceOwed: object;
  readonly CorrectBill: BillState;
  readonly ViewReport: { readonly range: "today" | "any" };
}

export type ActionTag = keyof Actions;

/** One action, tagged with its name. */
export type ActionOf<Tag extends ActionTag> = {
  readonly _tag: Tag;
} & Actions[Tag];

export type Action = { readonly [Tag in ActionTag]: ActionOf<Tag> }[ActionTag];

/**
 * Why `can()` said no. The UI turns each reason into a message.
 *
 * - `missing-permission`: the actor's Role doesn't hold `permission`.
 * - `owner-only`: only the Owner can do this.
 * - `not-own-role`: nobody changes their own Role, or the Permissions of the Role they hold.
 * - `owner-is-fixed`: the Owner can't be removed or given another Role; hand over the Owner Role instead.
 * - `owner-role-is-fixed`: the Owner Role can't be edited or deleted.
 * - `grants-more-than-held`: the Role would hold a Permission the actor doesn't.
 * - `role-in-use`: Members or Invites still hold the Role.
 * - `bill-paid`: the Bill is paid, so only a Correction can change it.
 * - `bill-not-paid`: a Correction is only for a paid Bill.
 * - `demo-venue`: a Demo venue can't send Invites or any email.
 * - `already-owner`: the Member is already the Owner.
 * - `owns-a-venue`: the User already owns a Venue, and an account has one.
 *   For DeleteAccount: the User owns a Venue, so it needs another Owner first.
 * - `wrong-email`: the Invite is for another email than the User's.
 * - `already-member`: the User is already a Member of the Venue.
 * - `not-a-member`: the User isn't a Member of the Venue, so they can't leave it.
 */
export type Denial =
  | { readonly reason: "missing-permission"; readonly permission: Permission }
  | {
      readonly reason:
        | "owner-only"
        | "not-own-role"
        | "owner-is-fixed"
        | "owner-role-is-fixed"
        | "grants-more-than-held"
        | "role-in-use"
        | "bill-paid"
        | "bill-not-paid"
        | "demo-venue"
        | "already-owner"
        | "owns-a-venue"
        | "wrong-email"
        | "already-member"
        | "not-a-member";
    };

export type Decision =
  | { readonly allowed: true }
  | ({ readonly allowed: false } & Denial);

const holds = (actor: Actor, permission: Permission) =>
  actor.role === "owner" ||
  (actor.role === "member" && actor.permissions.has(permission));

const holdsAll = (actor: Actor, wanted: ReadonlySet<Permission>) =>
  [...wanted].every((permission) => holds(actor, permission));

const needs = (actor: Actor, permission: Permission): Denial | undefined =>
  holds(actor, permission)
    ? undefined
    : { reason: "missing-permission" as const, permission };

const when = (condition: boolean, denial: Denial): Denial | undefined =>
  condition ? denial : undefined;

const ownerOnly = (actor: Actor) =>
  when(actor.role !== "owner", { reason: "owner-only" });

const grantsOnlyHeld = (actor: Actor, role: TargetRole) =>
  when(!holdsAll(actor, role.permissions), {
    reason: "grants-more-than-held",
  });

const unpaid = (billPaid: boolean) => when(billPaid, { reason: "bill-paid" });

type Rule<Tag extends ActionTag> = (
  actor: Actor,
  action: ActionOf<Tag>,
  venue: VenueFacts
) => readonly (Denial | undefined)[];

/** One Rule per action. A missing action is a compile error. */
type Rules = { readonly [Tag in ActionTag]: Rule<Tag> };

/** The checks for each action. The first denial wins. */
const rules: Rules = {
  // Any signed-in User may create a Venue and become its Owner.
  CreateVenue: (_actor, action) => [
    when(action.ownsAVenue, { reason: "owns-a-venue" }),
  ],
  // A User's own account: any signed-in User, but never an Owner, since
  // every Venue keeps exactly one Owner.
  DeleteAccount: (_actor, action) => [
    when(action.ownsAVenue, { reason: "owns-a-venue" }),
  ],
  DeleteVenue: (actor) => [ownerOnly(actor)],
  HandOverOwner: (actor, action) => [
    ownerOnly(actor),
    when(action.to.isSelf || action.to.isOwner, { reason: "already-owner" }),
    when(action.toOwnsAVenue, { reason: "owns-a-venue" }),
  ],
  EditSettings: (actor) => [needs(actor, "manage-settings")],
  SaveRole: (actor, action) => [
    needs(actor, "manage-roles"),
    when(action.isOwnerRole, { reason: "owner-role-is-fixed" }),
    when(action.isOwnRole, { reason: "not-own-role" }),
    grantsOnlyHeld(actor, action.role),
  ],
  DeleteRole: (actor, action) => [
    needs(actor, "manage-roles"),
    when(action.isOwnerRole, { reason: "owner-role-is-fixed" }),
    when(action.holders > 0, { reason: "role-in-use" }),
  ],
  InviteMember: (actor, action, venue) => [
    needs(actor, "invite-members"),
    when(venue.demo, { reason: "demo-venue" }),
    grantsOnlyHeld(actor, action.role),
  ],
  RevokeInvite: (actor) => [needs(actor, "invite-members")],
  // Only the invited email joins, and only once.
  AcceptInvite: (actor, action) => [
    when(!action.emailMatches, { reason: "wrong-email" }),
    when(actor.role !== "user", { reason: "already-member" }),
  ],
  ChangeMemberRole: (actor, action) => [
    needs(actor, "manage-members"),
    when(action.member.isSelf, { reason: "not-own-role" }),
    when(action.member.isOwner, { reason: "owner-is-fixed" }),
    grantsOnlyHeld(actor, action.role),
  ],
  RemoveMember: (actor, action) => [
    needs(actor, "manage-members"),
    when(action.member.isOwner, { reason: "owner-is-fixed" }),
  ],
  // The Owner can't leave: a Venue always has exactly one Owner.
  LeaveVenue: (actor) => [
    when(actor.role === "owner", { reason: "owner-is-fixed" }),
    when(actor.role === "user", { reason: "not-a-member" }),
  ],
  ManageTables: (actor) => [needs(actor, "manage-tables")],
  ManageRates: (actor) => [needs(actor, "manage-rates")],
  ManageMenu: (actor) => [needs(actor, "manage-menu")],
  SetMenuAvailability: (actor) => [needs(actor, "set-menu-availability")],
  ViewMenu: (actor) => [
    when(actor.role === "user", { reason: "not-a-member" }),
  ],
  ReserveTable: (actor) => [needs(actor, "reserve-tables")],
  ViewBoard: (actor) => [
    when(actor.role === "user", { reason: "not-a-member" }),
  ],
  StartSession: (actor) => [needs(actor, "start-sessions")],
  MoveSession: (actor) => [needs(actor, "move-sessions")],
  StopSession: (actor) => [needs(actor, "stop-sessions")],
  OverrideSessionTimes: (actor, action) => [
    needs(actor, "override-session-times"),
    unpaid(action.billPaid),
  ],
  // A Counter sale is only a Bill for Orders, so whoever adds Orders may
  // start one, and cancel it while nothing on it is billed.
  StartCounterSale: (actor) => [needs(actor, "add-orders")],
  CancelCounterSale: (actor, action) => [
    needs(actor, "add-orders"),
    unpaid(action.billPaid),
  ],
  AddOrder: (actor, action) => [
    needs(actor, "add-orders"),
    unpaid(action.billPaid),
  ],
  VoidOrder: (actor, action) => [
    needs(actor, "void-orders"),
    unpaid(action.billPaid),
  ],
  OverrideOrder: (actor, action) => [
    needs(actor, "override-orders"),
    unpaid(action.billPaid),
  ],
  ApplyDiscount: (actor, action) => [
    needs(actor, "apply-discounts"),
    unpaid(action.billPaid),
  ],
  OverrideLine: (actor, action) => [
    needs(actor, "override-lines"),
    unpaid(action.billPaid),
  ],
  RecordPayment: (actor, action) => [
    needs(actor, "record-payments"),
    unpaid(action.billPaid),
  ],
  RecordBalanceOwed: (actor, action) => [
    needs(actor, "record-balances-owed"),
    unpaid(action.billPaid),
  ],
  RecordWriteOff: (actor, action) => [
    needs(actor, "record-write-offs"),
    unpaid(action.billPaid),
  ],
  CollectBalanceOwed: (actor) => [needs(actor, "collect-balances-owed")],
  WriteOffBalanceOwed: (actor) => [needs(actor, "record-write-offs")],
  CorrectBill: (actor, action) => [
    needs(actor, "correct-bills"),
    when(!action.billPaid, { reason: "bill-not-paid" }),
  ],
  // Anyone who may see every range may also see today.
  ViewReport: (actor, action) => [
    action.range === "any" || holds(actor, "view-all-reports")
      ? needs(actor, "view-all-reports")
      : needs(actor, "view-today-report"),
  ],
};

/** Every action tag, so tests can prove each one has rows. */
export const actionTags: readonly ActionTag[] = Record.keys(rules);

/**
 * The one permission check (ADR 0006). The VenueObject calls it before every
 * Command, and the UI calls it to decide what to show.
 */
export const can = <Tag extends ActionTag>(
  actor: Actor,
  action: ActionOf<Tag>,
  venue: VenueFacts
): Decision => {
  const rule: Rule<Tag> = rules[action._tag];
  const denial = rule(actor, action, venue).find(Boolean);

  return denial ? { allowed: false, ...denial } : { allowed: true };
};
