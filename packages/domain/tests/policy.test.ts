import { describe, expect, it } from "vite-plus/test";

import type {
  Action,
  ActionTag,
  Actor,
  Decision,
  Permission,
  VenueFacts,
} from "../src/index.ts";
import { actionTags, can, permissions, starterRoles } from "../src/index.ts";

const owner: Actor = { role: "owner" };

const member = (...held: readonly Permission[]): Actor => ({
  role: "member",
  permissions: new Set(held),
});

const nobody = member();

/** A signed-in User who isn't a Member of the Venue. */
const user: Actor = { role: "user" };

const role = (...held: readonly Permission[]) => ({
  permissions: new Set(held),
});

const realVenue: VenueFacts = { demo: false };
const demoVenue: VenueFacts = { demo: true };

const someone = { isSelf: false, isOwner: false };
const self = { isSelf: true, isOwner: false };
const theOwner = { isSelf: false, isOwner: true };

type Expected = "allowed" | Extract<Decision, { allowed: false }>["reason"];

interface Row {
  readonly name: string;
  readonly actor: Actor;
  readonly action: Action;
  readonly venue?: VenueFacts;
  readonly expected: Expected;
}

const row = (
  name: string,
  actor: Actor,
  action: Action,
  expected: Expected,
  venue: VenueFacts = realVenue
): Row => ({ name, actor, action, venue, expected });

/** The rows for an action that needs one Permission and checks nothing else. */
const simple = (action: Action, permission: Permission) => [
  row("the Owner", owner, action, "allowed"),
  row(`a Member with ${permission}`, member(permission), action, "allowed"),
  row("a Member without it", nobody, action, "missing-permission"),
];

/** The rows for an action on a Bill that stops once the Bill is paid. */
const beforePaid = (
  make: (billPaid: boolean) => Action,
  permission: Permission
) => [
  ...simple(make(false), permission),
  row("the Owner, Bill paid", owner, make(true), "bill-paid"),
  row(
    `a Member with ${permission}, Bill paid`,
    member(permission),
    make(true),
    "bill-paid"
  ),
];

/**
 * The policy table (ADR 0006). Every action has rows for the Owner, a Member
 * whose Role holds the Permission, and a Member whose Role holds nothing.
 */
type Table = { readonly [Tag in ActionTag]: readonly Row[] };

const table: Table = {
  CreateVenue: [
    row(
      "a signed-in User without a Venue",
      user,
      { _tag: "CreateVenue", ownsAVenue: false },
      "allowed"
    ),
    row(
      "a signed-in User who owns a Venue",
      user,
      { _tag: "CreateVenue", ownsAVenue: true },
      "owns-a-venue"
    ),
  ],
  DeleteAccount: [
    row(
      "a signed-in User who owns no Venue",
      user,
      { _tag: "DeleteAccount", ownsAVenue: false },
      "allowed"
    ),
    row(
      "a signed-in User who owns a Venue",
      user,
      { _tag: "DeleteAccount", ownsAVenue: true },
      "owns-a-venue"
    ),
  ],
  DeleteVenue: [
    row("the Owner", owner, { _tag: "DeleteVenue" }, "allowed"),
    row(
      "a Member with every Permission",
      member(...permissions),
      { _tag: "DeleteVenue" },
      "owner-only"
    ),
    row("a Member without any", nobody, { _tag: "DeleteVenue" }, "owner-only"),
    row(
      "a signed-in User who isn't a Member",
      user,
      { _tag: "DeleteVenue" },
      "owner-only"
    ),
  ],
  HandOverOwner: [
    row(
      "the Owner",
      owner,
      { _tag: "HandOverOwner", to: someone, toOwnsAVenue: false },
      "allowed"
    ),
    row(
      "the Owner, to themselves",
      owner,
      { _tag: "HandOverOwner", to: self, toOwnsAVenue: false },
      "already-owner"
    ),
    row(
      "the Owner, to a Member who owns another Venue",
      owner,
      { _tag: "HandOverOwner", to: someone, toOwnsAVenue: true },
      "owns-a-venue"
    ),
    row(
      "a Member with every Permission",
      member(...permissions),
      { _tag: "HandOverOwner", to: someone, toOwnsAVenue: false },
      "owner-only"
    ),
    row(
      "a Member with every Permission, to themselves",
      member(...permissions),
      { _tag: "HandOverOwner", to: self, toOwnsAVenue: false },
      "owner-only"
    ),
    row(
      "a Member without any",
      nobody,
      { _tag: "HandOverOwner", to: someone, toOwnsAVenue: false },
      "owner-only"
    ),
  ],
  EditSettings: simple({ _tag: "EditSettings" }, "manage-settings"),
  SaveRole: [
    row(
      "the Owner",
      owner,
      {
        _tag: "SaveRole",
        role: role(...permissions),
        isOwnerRole: false,
        isOwnRole: false,
      },
      "allowed"
    ),
    row(
      "a Member with manage-roles, granting only what they hold",
      member("manage-roles", "start-sessions"),
      {
        _tag: "SaveRole",
        role: role("start-sessions"),
        isOwnerRole: false,
        isOwnRole: false,
      },
      "allowed"
    ),
    row(
      "a Member without it",
      nobody,
      { _tag: "SaveRole", role: role(), isOwnerRole: false, isOwnRole: false },
      "missing-permission"
    ),
    row(
      "a Member granting a Permission they don't hold",
      member("manage-roles"),
      {
        _tag: "SaveRole",
        role: role("correct-bills"),
        isOwnerRole: false,
        isOwnRole: false,
      },
      "grants-more-than-held"
    ),
    row(
      "the Owner, editing the Owner Role",
      owner,
      { _tag: "SaveRole", role: role(), isOwnerRole: true, isOwnRole: false },
      "owner-role-is-fixed"
    ),
    row(
      "a Member with manage-roles, editing the Role they hold",
      member("manage-roles", "start-sessions"),
      {
        _tag: "SaveRole",
        role: role("start-sessions"),
        isOwnerRole: false,
        isOwnRole: true,
      },
      "not-own-role"
    ),
    row(
      "a Member with manage-roles, editing a Role that holds more than they do",
      member("manage-roles", "start-sessions"),
      {
        _tag: "SaveRole",
        role: role("start-sessions", "void-orders"),
        isOwnerRole: false,
        isOwnRole: false,
      },
      "grants-more-than-held"
    ),
  ],
  DeleteRole: [
    ...simple(
      { _tag: "DeleteRole", isOwnerRole: false, holders: 0 },
      "manage-roles"
    ),
    row(
      "the Owner, Role still held",
      owner,
      { _tag: "DeleteRole", isOwnerRole: false, holders: 2 },
      "role-in-use"
    ),
    row(
      "the Owner, the Owner Role",
      owner,
      { _tag: "DeleteRole", isOwnerRole: true, holders: 1 },
      "owner-role-is-fixed"
    ),
    row(
      "a Member with manage-roles, Role still held",
      member("manage-roles"),
      { _tag: "DeleteRole", isOwnerRole: false, holders: 1 },
      "role-in-use"
    ),
    row(
      "a Member without manage-roles, Role still held",
      nobody,
      { _tag: "DeleteRole", isOwnerRole: false, holders: 3 },
      "missing-permission"
    ),
  ],
  InviteMember: [
    row(
      "the Owner",
      owner,
      { _tag: "InviteMember", role: role(...permissions) },
      "allowed"
    ),
    row(
      "a Member with invite-members, inviting to a Role they could grant",
      member("invite-members", "start-sessions"),
      { _tag: "InviteMember", role: role("start-sessions") },
      "allowed"
    ),
    row(
      "a Member with invite-members, inviting to a bigger Role",
      member("invite-members"),
      { _tag: "InviteMember", role: role("correct-bills") },
      "grants-more-than-held"
    ),
    row(
      "a Member without it",
      nobody,
      { _tag: "InviteMember", role: role() },
      "missing-permission"
    ),
    row(
      "the Owner of a Demo venue",
      owner,
      { _tag: "InviteMember", role: role() },
      "demo-venue",
      demoVenue
    ),
  ],
  RevokeInvite: simple({ _tag: "RevokeInvite" }, "invite-members"),
  AcceptInvite: [
    row(
      "a signed-in User with the invited email",
      user,
      { _tag: "AcceptInvite", emailMatches: true },
      "allowed"
    ),
    row(
      "a signed-in User with another email",
      user,
      { _tag: "AcceptInvite", emailMatches: false },
      "wrong-email"
    ),
    row(
      "a Member with the invited email",
      member("start-sessions"),
      { _tag: "AcceptInvite", emailMatches: true },
      "already-member"
    ),
    row(
      "a Member whose Role holds nothing",
      nobody,
      { _tag: "AcceptInvite", emailMatches: true },
      "already-member"
    ),
    row(
      "the Owner, with the invited email",
      owner,
      { _tag: "AcceptInvite", emailMatches: true },
      "already-member"
    ),
    row(
      "a Member with another email",
      member("invite-members"),
      { _tag: "AcceptInvite", emailMatches: false },
      "wrong-email"
    ),
  ],
  ChangeMemberRole: [
    row(
      "the Owner",
      owner,
      { _tag: "ChangeMemberRole", member: someone, role: role(...permissions) },
      "allowed"
    ),
    row(
      "a Member with manage-members, granting only what they hold",
      member("manage-members", "start-sessions"),
      {
        _tag: "ChangeMemberRole",
        member: someone,
        role: role("start-sessions"),
      },
      "allowed"
    ),
    row(
      "a Member with manage-members, granting more than they hold",
      member("manage-members"),
      {
        _tag: "ChangeMemberRole",
        member: someone,
        role: role("correct-bills"),
      },
      "grants-more-than-held"
    ),
    row(
      "a Member with manage-members, changing their own Role",
      member(...permissions),
      { _tag: "ChangeMemberRole", member: self, role: role() },
      "not-own-role"
    ),
    row(
      "a Member with manage-members, changing the Owner",
      member(...permissions),
      { _tag: "ChangeMemberRole", member: theOwner, role: role() },
      "owner-is-fixed"
    ),
    row(
      "a Member without it",
      nobody,
      { _tag: "ChangeMemberRole", member: someone, role: role() },
      "missing-permission"
    ),
  ],
  RemoveMember: [
    ...simple({ _tag: "RemoveMember", member: someone }, "manage-members"),
    row(
      "a Member with manage-members, removing the Owner",
      member("manage-members"),
      { _tag: "RemoveMember", member: theOwner },
      "owner-is-fixed"
    ),
    row(
      "a Member with manage-members, removing themselves",
      member("manage-members"),
      { _tag: "RemoveMember", member: self },
      "allowed"
    ),
  ],
  LeaveVenue: [
    row("the Owner", owner, { _tag: "LeaveVenue" }, "owner-is-fixed"),
    row(
      "a Member with every Permission",
      member(...permissions),
      { _tag: "LeaveVenue" },
      "allowed"
    ),
    row("a Member without any", nobody, { _tag: "LeaveVenue" }, "allowed"),
    row(
      "a User who isn't a Member",
      user,
      { _tag: "LeaveVenue" },
      "not-a-member"
    ),
  ],
  ManageTables: simple({ _tag: "ManageTables" }, "manage-tables"),
  ManageRates: simple({ _tag: "ManageRates" }, "manage-rates"),
  ManageMenu: simple({ _tag: "ManageMenu" }, "manage-menu"),
  SetMenuAvailability: simple(
    { _tag: "SetMenuAvailability" },
    "set-menu-availability"
  ),
  ViewMenu: [
    row("the Owner", owner, { _tag: "ViewMenu" }, "allowed"),
    row(
      "a Member with every Permission",
      member(...permissions),
      { _tag: "ViewMenu" },
      "allowed"
    ),
    row("a Member without any", nobody, { _tag: "ViewMenu" }, "allowed"),
    row(
      "a User who isn't a Member",
      user,
      { _tag: "ViewMenu" },
      "not-a-member"
    ),
  ],
  ReserveTable: simple({ _tag: "ReserveTable" }, "reserve-tables"),
  ViewBoard: [
    row("the Owner", owner, { _tag: "ViewBoard" }, "allowed"),
    row(
      "a Member with every Permission",
      member(...permissions),
      { _tag: "ViewBoard" },
      "allowed"
    ),
    row("a Member without any", nobody, { _tag: "ViewBoard" }, "allowed"),
    row(
      "a User who isn't a Member",
      user,
      { _tag: "ViewBoard" },
      "not-a-member"
    ),
  ],
  StartSession: simple({ _tag: "StartSession" }, "start-sessions"),
  MoveSession: simple({ _tag: "MoveSession" }, "move-sessions"),
  StopSession: simple({ _tag: "StopSession" }, "stop-sessions"),
  OverrideSessionTimes: beforePaid(
    (billPaid) => ({ _tag: "OverrideSessionTimes", billPaid }),
    "override-session-times"
  ),
  StartCounterSale: simple({ _tag: "StartCounterSale" }, "add-orders"),
  CancelCounterSale: beforePaid(
    (billPaid) => ({ _tag: "CancelCounterSale", billPaid }),
    "add-orders"
  ),
  AddOrder: beforePaid(
    (billPaid) => ({ _tag: "AddOrder", billPaid }),
    "add-orders"
  ),
  VoidOrder: beforePaid(
    (billPaid) => ({ _tag: "VoidOrder", billPaid }),
    "void-orders"
  ),
  OverrideOrder: beforePaid(
    (billPaid) => ({ _tag: "OverrideOrder", billPaid }),
    "override-orders"
  ),
  ApplyDiscount: beforePaid(
    (billPaid) => ({ _tag: "ApplyDiscount", billPaid }),
    "apply-discounts"
  ),
  OverrideLine: beforePaid(
    (billPaid) => ({ _tag: "OverrideLine", billPaid }),
    "override-lines"
  ),
  RecordPayment: beforePaid(
    (billPaid) => ({ _tag: "RecordPayment", billPaid }),
    "record-payments"
  ),
  RecordBalanceOwed: beforePaid(
    (billPaid) => ({ _tag: "RecordBalanceOwed", billPaid }),
    "record-balances-owed"
  ),
  RecordWriteOff: beforePaid(
    (billPaid) => ({ _tag: "RecordWriteOff", billPaid }),
    "record-write-offs"
  ),
  CollectBalanceOwed: simple(
    { _tag: "CollectBalanceOwed" },
    "collect-balances-owed"
  ),
  WriteOffBalanceOwed: [
    ...simple({ _tag: "WriteOffBalanceOwed" }, "record-write-offs"),
    row(
      "a Member with collect-balances-owed only",
      member("collect-balances-owed"),
      { _tag: "WriteOffBalanceOwed" },
      "missing-permission"
    ),
  ],
  CorrectBill: [
    ...simple({ _tag: "CorrectBill", billPaid: true }, "correct-bills"),
    row(
      "the Owner, Bill not paid yet",
      owner,
      { _tag: "CorrectBill", billPaid: false },
      "bill-not-paid"
    ),
  ],
  ViewReport: [
    ...simple({ _tag: "ViewReport", range: "today" }, "view-today-report"),
    ...simple({ _tag: "ViewReport", range: "any" }, "view-all-reports"),
    row(
      "a Member with view-all-reports, today",
      member("view-all-reports"),
      { _tag: "ViewReport", range: "today" },
      "allowed"
    ),
    row(
      "a Member with view-today-report, any range",
      member("view-today-report"),
      { _tag: "ViewReport", range: "any" },
      "missing-permission"
    ),
  ],
};

/**
 * Actions for a User who isn't a Member yet, or that aren't about one Venue:
 * creating a Venue, which doesn't exist yet, accepting an Invite, and
 * deleting their own account.
 */
const forUsers: ReadonlySet<ActionTag> = new Set([
  "CreateVenue",
  "AcceptInvite",
  "DeleteAccount",
]);

const outcome = (decision: Decision): Expected =>
  decision.allowed ? "allowed" : decision.reason;

describe(can, () => {
  describe.each(actionTags)("%s", (tag) => {
    it.each(table[tag].map((r) => [r.name, r] as const))("%s", (_, r) => {
      expect(outcome(can(r.actor, r.action, r.venue ?? realVenue))).toBe(
        r.expected
      );
    });
  });

  it("keeps a User who isn't a Member from every Venue action", () => {
    const rows = actionTags
      .filter((tag) => !forUsers.has(tag))
      .flatMap((tag) => table[tag]);

    for (const r of rows) {
      expect(outcome(can(user, r.action, r.venue ?? realVenue))).not.toBe(
        "allowed"
      );
    }
  });

  it.each(actionTags.filter((tag) => !forUsers.has(tag)))(
    "%s has rows for the Owner and for Members",
    (tag) => {
      const rows = table[tag];
      expect(rows.some((r) => r.actor.role === "owner")).toBeTruthy();
      expect(rows.some((r) => r.actor === nobody)).toBeTruthy();
      expect(
        rows.some(
          (r) => r.actor.role === "member" && r.actor.permissions.size > 0
        )
      ).toBeTruthy();
    }
  );

  it.each(permissions)("%s allows at least one action", (permission) => {
    const allowedAlone = actionTags
      .flatMap((tag) => table[tag])
      .some(
        (r) =>
          outcome(can(member(permission), r.action, r.venue ?? realVenue)) ===
          "allowed"
      );

    expect(allowedAlone).toBeTruthy();
  });

  it("names the missing Permission", () => {
    expect(can(nobody, { _tag: "EditSettings" }, realVenue)).toStrictEqual({
      allowed: false,
      reason: "missing-permission",
      permission: "manage-settings",
    });
  });
});

const starter = (name: string) =>
  member(...(starterRoles.find((r) => r.name === name)?.permissions ?? []));

describe("starter Roles", () => {
  it.each([
    { _tag: "StartSession" },
    { _tag: "StopSession" },
    { _tag: "AddOrder", billPaid: false },
    { _tag: "StartCounterSale" },
    { _tag: "CancelCounterSale", billPaid: false },
    { _tag: "RecordPayment", billPaid: false },
    { _tag: "ViewReport", range: "today" },
  ] satisfies readonly Action[])("lets a Cashier $_tag", (action) => {
    expect(outcome(can(starter("Cashier"), action, realVenue))).toBe("allowed");
  });

  it.each([
    { _tag: "EditSettings" },
    { _tag: "SaveRole", role: role(), isOwnerRole: false, isOwnRole: false },
    { _tag: "ApplyDiscount", billPaid: false },
    { _tag: "ViewReport", range: "any" },
  ] satisfies readonly Action[])("keeps a Cashier from $_tag", (action) => {
    expect(outcome(can(starter("Cashier"), action, realVenue))).toBe(
      "missing-permission"
    );
  });

  it("gives an Admin every Permission but not the Owner's actions", () => {
    const admin = starter("Admin");
    expect(outcome(can(admin, { _tag: "EditSettings" }, realVenue))).toBe(
      "allowed"
    );
    expect(outcome(can(admin, { _tag: "DeleteVenue" }, realVenue))).toBe(
      "owner-only"
    );
  });
});
