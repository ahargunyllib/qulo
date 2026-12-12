import { Schema } from "effect";

/**
 * Every Permission a Role can hold (ADR 0006). The list is fixed in code;
 * which Permissions each Role holds is data in the Venue.
 *
 * Deleting the Venue and handing over the Owner Role are not here: only the
 * Owner can do them, and no Role can be granted them.
 */
export const permissions = [
  "manage-settings",
  "manage-roles",
  "invite-members",
  "manage-members",
  "manage-tables",
  "manage-rates",
  "manage-menu",
  "set-menu-availability",
  "reserve-tables",
  "start-sessions",
  "move-sessions",
  "stop-sessions",
  "override-session-times",
  "add-orders",
  "void-orders",
  "override-orders",
  "apply-discounts",
  "override-lines",
  "record-payments",
  "record-balances-owed",
  "collect-balances-owed",
  "record-write-offs",
  "correct-bills",
  "view-today-report",
  "view-all-reports",
] as const;

export const Permission = Schema.Literals(permissions);

export type Permission = typeof Permission.Type;

/** What each Permission allows, in the words the Roles page shows. */
export const permissionDescriptions: Readonly<Record<Permission, string>> = {
  "manage-settings": "Change the Venue settings, such as rounding and tax.",
  "manage-roles": "Make, edit and delete Roles.",
  "invite-members": "Invite people and revoke Invites.",
  "manage-members": "Change a Member's Role and remove Members.",
  "manage-tables": "Add, edit and remove Table types and Tables.",
  "manage-rates": "Change Rate rules, Special dates and Packages.",
  "manage-menu":
    "Add, edit, reorder and archive Menu items and Menu categories.",
  "set-menu-availability": "Mark a Menu item as sold out or available.",
  "reserve-tables": "Mark a Table as reserved and clear it.",
  "start-sessions": "Start a Session on a free Table.",
  "move-sessions": "Move a Session to another Table.",
  "stop-sessions": "Stop a Session.",
  "override-session-times":
    "Fix a Session's start or stop time, with a reason.",
  "add-orders": "Add Orders to a Session, and start and cancel a Counter sale.",
  "void-orders": "Void an Order before the Bill is paid.",
  "override-orders": "Change an Order's price or quantity, with a reason.",
  "apply-discounts": "Give a discount on a Bill, with a reason.",
  "override-lines":
    "Change a Line's amount or skip the Minimum charge, with a reason.",
  "record-payments": "Record Payments for a Bill.",
  "record-balances-owed":
    "Leave an unpaid part of a Bill as a Balance owed under the customer's name.",
  "collect-balances-owed": "Record a Payment for a Balance owed.",
  "record-write-offs": "Give up an unpaid part of a Bill, with a reason.",
  "correct-bills": "Add a Correction to a paid Bill, with a reason.",
  "view-today-report": "See today's report.",
  "view-all-reports": "See reports for any range of days.",
};

/** The starter Roles every new Venue gets. The Venue can edit or delete them. */
export const starterRoles: readonly {
  readonly name: string;
  readonly permissions: readonly Permission[];
}[] = [
  { name: "Admin", permissions },
  {
    name: "Cashier",
    permissions: [
      "set-menu-availability",
      "reserve-tables",
      "start-sessions",
      "move-sessions",
      "stop-sessions",
      "add-orders",
      "void-orders",
      "record-payments",
      "view-today-report",
    ],
  },
];
