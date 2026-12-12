import { Schema } from "effect";

import { LineAmount, LineRef } from "./bill-overrides.ts";
import { BusinessDay, BusinessDayCutoff } from "./business-day.ts";
import {
  BalanceOwedId,
  BalanceOwedNote,
  CustomerName,
  PaymentAmount,
  PaymentId,
  WriteOffReason,
} from "./checkout.ts";
import { Correction, CorrectionId, CorrectionReason } from "./correction.ts";
import { CounterSaleLabel } from "./counter-sale.ts";
import { DiscountReason } from "./discount.ts";
import { InviteId, SealedInviteToken } from "./invite.ts";
import {
  MenuCategoryId,
  MenuCategoryName,
  MenuItemId,
  MenuItemName,
  MenuItemPrice,
} from "./menu.ts";
import {
  BillId,
  OrderId,
  OrderNote,
  OrderPrice,
  OrderQuantity,
  VoidReason,
} from "./order.ts";
import { PackageId, PackageName } from "./package.ts";
import { Permission } from "./permission.ts";
import { Discount } from "./pricing/bill.ts";
import { Rupiah } from "./pricing/money.ts";
import { PackageTerms } from "./pricing/package.ts";
import {
  LocalDate,
  SpecialDateWindow,
  TableTypeId,
  TimeWindow,
} from "./pricing/rate-rules.ts";
import { PricingSettings } from "./pricing/settings.ts";
import { RateRulesVersion, SpecialDateId, SpecialDateName } from "./rates.ts";
import { ReceiptLine, ReceiptToken, ReceiptVenue } from "./receipt.ts";
import { ReservationNote } from "./reservation.ts";
import { OverriddenTime, OverrideReason } from "./session-times.ts";
import { SegmentId, SessionId, SessionKind } from "./session.ts";
import { TableId, TableName, TableTypeName } from "./table.ts";
import { Email, Timestamp, UserId } from "./user.ts";
import {
  PaymentMethodName,
  SomeVenueSettings,
  VenueSettings,
} from "./venue-settings.ts";
import { Role, RoleId, RoleName, VenueId, VenueName } from "./venue.ts";

/** A UUIDv7, so Events sort by the time they were written. */
export const EventId = Schema.String.check(Schema.isUUID(7)).pipe(
  Schema.brand("EventId")
);

export type EventId = typeof EventId.Type;

/** Follows one Command from the request to its Events and every Handler that ran. */
export const CorrelationId = Schema.String.pipe(Schema.brand("CorrelationId"));

export type CorrelationId = typeof CorrelationId.Type;

/** The fields every Event carries besides its type and payload. */
export const eventEnvelope = {
  id: EventId,
  venueId: VenueId,
  /** The User whose Command wrote the Event. */
  actorId: UserId,
  correlationId: CorrelationId,
  /** From the server clock, in UTC. */
  occurredAt: Timestamp,
};

/**
 * An Event's schema: the envelope, a versioned `type` such as
 * `VenueCreated.v1`, and the payload. A merged version never changes, so a
 * breaking change adds the next version (ADR 0003).
 */
export const makeEvent = <
  const Type extends `${string}.v${number}`,
  const Payload extends Schema.Struct.Fields,
>(
  type: Type,
  payload: Payload
) =>
  Schema.Struct({
    type: Schema.tag(type),
    ...eventEnvelope,
    payload: Schema.Struct(payload),
  });

/**
 * A User created a Venue and became its Owner, with the setup answers of the
 * time. Written until Create Venue asked every Venue setting. Its settings
 * are frozen here, so later settings never change this version.
 */
export const VenueCreatedV1 = makeEvent("VenueCreated.v1", {
  name: VenueName,
  ownerId: UserId,
  settings: Schema.Struct({
    timeZone: Schema.TimeZoneNamedFromString,
    businessDayCutoff: BusinessDayCutoff,
  }),
  roles: Schema.Array(Role),
});

export type VenueCreatedV1 = typeof VenueCreatedV1.Type;

/**
 * A User created a Venue and became its Owner. The Venue starts with the
 * starter Roles and the answer to every Venue setting from setup.
 */
export const VenueCreated = makeEvent("VenueCreated.v2", {
  name: VenueName,
  ownerId: UserId,
  settings: VenueSettings,
  roles: Schema.Array(Role),
});

export type VenueCreated = typeof VenueCreated.Type;

/**
 * The Venue that `VenueCreated.v2` created in the same transaction is a Demo
 * venue: a visitor's, from seed data, with no sign-up. Cron deletes it at
 * `expiresAt`, 24 hours later, through the normal deletion path. It can't
 * send email or Invites (`can()`).
 */
export const DemoVenueCreated = makeEvent("DemoVenueCreated.v1", {
  expiresAt: Timestamp,
});

export type DemoVenueCreated = typeof DemoVenueCreated.Type;

/**
 * A Member changed Venue settings. `changed` holds the new value of each
 * setting that changed, and `previous` its value before. Settings that didn't
 * change are in neither. It prices Bills from then on and never reprices a
 * paid Bill (ADR 0008).
 */
export const VenueSettingsChanged = makeEvent("VenueSettingsChanged.v1", {
  changed: SomeVenueSettings,
  previous: SomeVenueSettings,
});

export type VenueSettingsChanged = typeof VenueSettingsChanged.Type;

/**
 * A Member invited an email address to join the Venue with one of its Roles.
 * `tokenHash` is the SHA-256 of the Invite link's token, as hex: the token
 * itself is never stored. The Invite works until `expiresAt`.
 *
 * Written until #104, while the Worker emailed the link. It holds no way
 * back to the link, so the `email` Handler doesn't want it.
 */
const memberInvitedFields = {
  inviteId: InviteId,
  email: Email,
  roleId: RoleId,
  tokenHash: Schema.String,
  expiresAt: Timestamp,
};

export const MemberInvitedV1 = makeEvent(
  "MemberInvited.v1",
  memberInvitedFields
);

export type MemberInvitedV1 = typeof MemberInvitedV1.Type;

/**
 * A Member invited an email, as `MemberInvited.v1` says, with what the
 * `email` Handler needs to send the link (#104). `sealedToken` is the
 * link's token sealed with the Worker's `INVITE_TOKEN_KEY`
 * (`SealedInviteToken`), so neither the log nor D1 holds the token in plain
 * text. It is empty when no key was set up, and then no email goes out.
 * `venueName` and `roleName` are the names when the Invite was sent, which
 * the email shows.
 */
export const MemberInvited = makeEvent("MemberInvited.v2", {
  ...memberInvitedFields,
  roleName: RoleName,
  venueName: VenueName,
  sealedToken: Schema.OptionFromNullOr(SealedInviteToken),
});

export type MemberInvited = typeof MemberInvited.Type;

/** A Member revoked a pending Invite, so its link no longer works. */
export const InviteRevoked = makeEvent("InviteRevoked.v1", {
  inviteId: InviteId,
});

export type InviteRevoked = typeof InviteRevoked.Type;

/**
 * A User accepted an Invite and became a Member with its Role. The actor is
 * the User who joined.
 */
export const MemberJoined = makeEvent("MemberJoined.v1", {
  inviteId: InviteId,
  userId: UserId,
  roleId: RoleId,
});

export type MemberJoined = typeof MemberJoined.Type;

/**
 * A Member made a Role or edited one. `name` and `permissions` are the Role
 * as saved. `previous` is the Role before an edit, and empty when the Role is
 * new. The change applies to every holder from their next request.
 */
export const RoleSaved = makeEvent("RoleSaved.v1", {
  roleId: RoleId,
  name: RoleName,
  permissions: Schema.Array(Permission),
  previous: Schema.OptionFromNullOr(
    Schema.Struct({ name: RoleName, permissions: Schema.Array(Permission) })
  ),
});

export type RoleSaved = typeof RoleSaved.Type;

/**
 * A Member deleted a Role that no Member or pending Invite held. `name` is
 * the Role's name when it was deleted.
 */
export const RoleDeleted = makeEvent("RoleDeleted.v1", {
  roleId: RoleId,
  name: RoleName,
});

export type RoleDeleted = typeof RoleDeleted.Type;

/**
 * A Member gave another Member a different Role. `previousRoleId` is the Role
 * they held before. The new Role applies from their next request.
 */
export const MemberRoleChanged = makeEvent("MemberRoleChanged.v1", {
  userId: UserId,
  roleId: RoleId,
  previousRoleId: RoleId,
});

export type MemberRoleChanged = typeof MemberRoleChanged.Type;

/**
 * A Member left the Venue. `roleId` is the Role they held. When the actor is
 * the Member themselves, they left on their own. Otherwise a Member with
 * `manage-members` removed them. Either way they lose access from their next
 * request.
 */
export const MemberRemoved = makeEvent("MemberRemoved.v1", {
  userId: UserId,
  roleId: RoleId,
});

export type MemberRemoved = typeof MemberRemoved.Type;

/**
 * The Owner handed the Owner Role to another Member. `from` is the Owner
 * before, who now holds `fromRoleId`, a Role they picked. `to` is the new
 * Owner, who held `toPreviousRoleId` before.
 */
export const OwnerHandedOver = makeEvent("OwnerHandedOver.v1", {
  from: UserId,
  fromRoleId: RoleId,
  to: UserId,
  toPreviousRoleId: RoleId,
});

export type OwnerHandedOver = typeof OwnerHandedOver.Type;

/**
 * The Owner deleted the Venue, or cron deleted an expired Demo venue in its
 * Owner's name. From then on its VenueObject refuses every
 * Command and read as not found. Once the Venue's D1 rows are deleted, it
 * erases its storage, this Event and the rest of the log with it.
 */
export const VenueDeleted = makeEvent("VenueDeleted.v1", {});

export type VenueDeleted = typeof VenueDeleted.Type;

/**
 * A Member added a Table type or renamed one. `previous` is the Table type
 * before a rename, and empty when it is new. Setup writes one for each Table
 * type it starts with.
 */
export const TableTypeSaved = makeEvent("TableTypeSaved.v1", {
  tableTypeId: TableTypeId,
  name: TableTypeName,
  previous: Schema.OptionFromNullOr(Schema.Struct({ name: TableTypeName })),
});

export type TableTypeSaved = typeof TableTypeSaved.Type;

/**
 * A Member archived a Table type that no active Table used. It is hidden
 * from then on, and past Sessions still name it. `name` is its name then.
 */
export const TableTypeArchived = makeEvent("TableTypeArchived.v1", {
  tableTypeId: TableTypeId,
  name: TableTypeName,
});

export type TableTypeArchived = typeof TableTypeArchived.Type;

/**
 * A Member added a Table, or renamed one or moved it to another Table type.
 * `previous` is the Table before an edit, and empty when it is new. A new
 * Table goes last in the Venue's order. Setup writes one for each Table it
 * starts with, in order.
 */
export const TableSaved = makeEvent("TableSaved.v1", {
  tableId: TableId,
  name: TableName,
  tableTypeId: TableTypeId,
  previous: Schema.OptionFromNullOr(
    Schema.Struct({ name: TableName, tableTypeId: TableTypeId })
  ),
});

export type TableSaved = typeof TableSaved.Type;

/**
 * A Member archived a Table with no running Session. It leaves the Board and
 * the order, and past Sessions still name it. `name` and `tableTypeId` are
 * the Table's then.
 */
export const TableArchived = makeEvent("TableArchived.v1", {
  tableId: TableId,
  name: TableName,
  tableTypeId: TableTypeId,
});

export type TableArchived = typeof TableArchived.Type;

/**
 * A Member put the active Tables in a new order, the order the Board shows.
 * `tableIds` lists every active Table once, first to last, and `previous`
 * the order before.
 */
export const TablesReordered = makeEvent("TablesReordered.v1", {
  tableIds: Schema.Array(TableId),
  previous: Schema.Array(TableId),
});

export type TablesReordered = typeof TablesReordered.Type;

/**
 * A Member added a Package or edited one. `terms` are what a Package session
 * copies when it starts, so an edit never changes a Session that already
 * started. `previous` is the Package before an edit, and empty when it is new.
 */
export const PackageSaved = makeEvent("PackageSaved.v1", {
  packageId: PackageId,
  name: PackageName,
  terms: PackageTerms,
  previous: Schema.OptionFromNullOr(
    Schema.Struct({ name: PackageName, terms: PackageTerms })
  ),
});

export type PackageSaved = typeof PackageSaved.Type;

/**
 * A Member archived a Package. New Sessions can't start with it, and running
 * and past Sessions keep the terms they copied. `name` and `tableTypeId` are
 * the Package's then.
 */
export const PackageArchived = makeEvent("PackageArchived.v1", {
  packageId: PackageId,
  name: PackageName,
  tableTypeId: TableTypeId,
});

export type PackageArchived = typeof PackageArchived.Type;

/**
 * A Member added a Menu category or renamed one. `previous` is the Menu
 * category before a rename, and empty when it is new. A new one goes last in
 * the Venue's order.
 */
export const MenuCategorySaved = makeEvent("MenuCategorySaved.v1", {
  menuCategoryId: MenuCategoryId,
  name: MenuCategoryName,
  previous: Schema.OptionFromNullOr(Schema.Struct({ name: MenuCategoryName })),
});

export type MenuCategorySaved = typeof MenuCategorySaved.Type;

/**
 * A Member archived a Menu category that no active Menu item used. It leaves
 * the Menu, and past Orders still name their Menu items. `name` is its name
 * then.
 */
export const MenuCategoryArchived = makeEvent("MenuCategoryArchived.v1", {
  menuCategoryId: MenuCategoryId,
  name: MenuCategoryName,
});

export type MenuCategoryArchived = typeof MenuCategoryArchived.Type;

/**
 * A Member put the active Menu categories in a new order. `menuCategoryIds`
 * lists every active Menu category once, first to last, and `previous` the
 * order before.
 */
export const MenuCategoriesReordered = makeEvent("MenuCategoriesReordered.v1", {
  menuCategoryIds: Schema.Array(MenuCategoryId),
  previous: Schema.Array(MenuCategoryId),
});

export type MenuCategoriesReordered = typeof MenuCategoriesReordered.Type;

/**
 * A Member added a Menu item, or edited its name, Menu category or price.
 * `previous` is the Menu item before an edit, and empty when it is new. A new
 * Menu item is available, and goes last in the Venue's order, as does one
 * moved to another Menu category. An Order copies the price when it is
 * added, so a new price never changes an Order.
 */
export const MenuItemSaved = makeEvent("MenuItemSaved.v1", {
  menuItemId: MenuItemId,
  name: MenuItemName,
  menuCategoryId: MenuCategoryId,
  price: MenuItemPrice,
  previous: Schema.OptionFromNullOr(
    Schema.Struct({
      name: MenuItemName,
      menuCategoryId: MenuCategoryId,
      price: MenuItemPrice,
    })
  ),
});

export type MenuItemSaved = typeof MenuItemSaved.Type;

/**
 * A Member archived a Menu item. It leaves the Menu and can't be ordered,
 * and past Orders still name it. `name` and `menuCategoryId` are the Menu
 * item's then.
 */
export const MenuItemArchived = makeEvent("MenuItemArchived.v1", {
  menuItemId: MenuItemId,
  name: MenuItemName,
  menuCategoryId: MenuCategoryId,
});

export type MenuItemArchived = typeof MenuItemArchived.Type;

/**
 * A Member put the active Menu items in a new order. `menuItemIds` lists
 * every active Menu item once, first to last, and `previous` the order
 * before. The Menu shows each Menu category's items in this order.
 */
export const MenuItemsReordered = makeEvent("MenuItemsReordered.v1", {
  menuItemIds: Schema.Array(MenuItemId),
  previous: Schema.Array(MenuItemId),
});

export type MenuItemsReordered = typeof MenuItemsReordered.Type;

/**
 * A Member marked a Menu item sold out (`available` false) or available
 * again (true). It was the other way before. A sold-out Menu item can't be
 * ordered until it is back.
 */
export const MenuItemAvailabilityChanged = makeEvent(
  "MenuItemAvailabilityChanged.v1",
  {
    menuItemId: MenuItemId,
    available: Schema.Boolean,
  }
);

export type MenuItemAvailabilityChanged =
  typeof MenuItemAvailabilityChanged.Type;

/**
 * A Member set a Table type's weekly Time windows and their rates, which
 * cover the week exactly once. `version` is the Rate rules' new version, in
 * force from `occurredAt`. `previous` is the weekly windows before, and empty
 * when the Table type had none: setup, or a new Table type with its rate.
 * It never reprices a stopped Session.
 */
export const RateRulesChanged = makeEvent("RateRulesChanged.v1", {
  tableTypeId: TableTypeId,
  version: RateRulesVersion,
  weekly: Schema.Array(TimeWindow),
  previous: Schema.OptionFromNullOr(
    Schema.Struct({ weekly: Schema.Array(TimeWindow) })
  ),
});

export type RateRulesChanged = typeof RateRulesChanged.Type;

/**
 * A Member added a Special date to a Table type, or edited one. Its windows
 * cover the date exactly once and replace the weekly ones for its Business
 * day. `version` is the Rate rules' new version. `previous` is the Special
 * date before an edit, and empty when it is new.
 */
export const SpecialDateSaved = makeEvent("SpecialDateSaved.v1", {
  tableTypeId: TableTypeId,
  version: RateRulesVersion,
  specialDateId: SpecialDateId,
  date: LocalDate,
  name: Schema.OptionFromNullOr(SpecialDateName),
  windows: Schema.Array(SpecialDateWindow),
  previous: Schema.OptionFromNullOr(
    Schema.Struct({
      date: LocalDate,
      name: Schema.OptionFromNullOr(SpecialDateName),
      windows: Schema.Array(SpecialDateWindow),
    })
  ),
});

export type SpecialDateSaved = typeof SpecialDateSaved.Type;

/**
 * A Member removed a Special date from a Table type, so the weekly windows
 * price its date again. `date` and `name` are the Special date's then.
 * `version` is the Rate rules' new version.
 */
export const SpecialDateRemoved = makeEvent("SpecialDateRemoved.v1", {
  tableTypeId: TableTypeId,
  version: RateRulesVersion,
  specialDateId: SpecialDateId,
  date: LocalDate,
  name: Schema.OptionFromNullOr(SpecialDateName),
});

export type SpecialDateRemoved = typeof SpecialDateRemoved.Type;

/**
 * A Member started a Session on a Free Table, at `occurredAt` by the server
 * clock. Its first Segment, `segmentId`, plays on `tableId`, of
 * `tableTypeId`, and is priced by that Table type's Rate rules version
 * `rateRulesVersion`, in force when it started, so a later rate change never
 * reprices it. `session` is an Open session, or a Package session with the
 * terms it copied. Starting clears the Table's Reserved flag: when it was
 * Reserved, the same transaction writes `TableReservationCleared.v1` next.
 */
export const SessionStarted = makeEvent("SessionStarted.v1", {
  sessionId: SessionId,
  segmentId: SegmentId,
  tableId: TableId,
  tableTypeId: TableTypeId,
  rateRulesVersion: RateRulesVersion,
  session: SessionKind,
});

export type SessionStarted = typeof SessionStarted.Type;

/**
 * A Member stopped a Session at `occurredAt` by the server clock. Its last
 * Segment, `segmentId` on `tableId`, ends then, and the Table is Free again.
 * The Session is awaiting payment. `tableTime` is its table time in whole
 * rupiah, priced by the pricing engine from each Segment's Rate rules version
 * and `settings`, the Venue's pricing settings at the stop. `minutes` were
 * played and `billedMinutes` billed by the Rate rules after rounding.
 */
export const SessionStopped = makeEvent("SessionStopped.v1", {
  sessionId: SessionId,
  segmentId: SegmentId,
  tableId: TableId,
  minutes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  billedMinutes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  tableTime: Rupiah,
  settings: PricingSettings,
});

export type SessionStopped = typeof SessionStopped.Type;

/**
 * A Member marked a Table as Reserved, with an optional `note` for staff such
 * as "Budi, 20:00". It has no countdown, and a Playing Table can be Reserved
 * for after its Session. `previous` is the flag before, when the Table was
 * already Reserved and this changed its note, and empty when it wasn't.
 */
export const TableReserved = makeEvent("TableReserved.v1", {
  tableId: TableId,
  note: Schema.OptionFromNullOr(ReservationNote),
  previous: Schema.OptionFromNullOr(
    Schema.Struct({ note: Schema.OptionFromNullOr(ReservationNote) })
  ),
});

export type TableReserved = typeof TableReserved.Type;

/**
 * A Table's Reserved flag was cleared. `note` was its note. `sessionId` is
 * the Session that cleared it by starting on the Table, or moving onto it,
 * and empty when a Member cleared it by hand.
 */
export const TableReservationCleared = makeEvent("TableReservationCleared.v1", {
  tableId: TableId,
  note: Schema.OptionFromNullOr(ReservationNote),
  sessionId: Schema.OptionFromNullOr(SessionId),
});

export type TableReservationCleared = typeof TableReservationCleared.Type;

/**
 * A Member moved a running Session to a Free Table, at `occurredAt` by the
 * server clock. Its Segment `endedSegmentId` on `fromTableId` ended then, and
 * its next Segment, `segmentId`, started on `tableId` at the same instant.
 * The new Segment is priced by `tableTypeId`'s Rate rules version
 * `rateRulesVersion`, in force when it started. When the new Table was
 * Reserved, the same transaction writes `TableReservationCleared.v1` next.
 */
export const SessionMoved = makeEvent("SessionMoved.v1", {
  sessionId: SessionId,
  endedSegmentId: SegmentId,
  fromTableId: TableId,
  segmentId: SegmentId,
  tableId: TableId,
  tableTypeId: TableTypeId,
  rateRulesVersion: RateRulesVersion,
});

export type SessionMoved = typeof SessionMoved.Type;

/**
 * A Member made an Override of a Session's times, at `occurredAt` by the
 * server clock, with a `reason`. Each change names a time by its Segment and
 * edge, with the time in force before (`previous`) and the new one (`at`). A
 * move is the start of the Segment after it, so it moves the end of the
 * Segment before it too. The recorded times never change: pricing and the
 * Board use the effective ones. `repriced` is the table time of a stopped
 * Session priced again with the effective times, each Segment by its Rate
 * rules version and `settings`, the Venue's pricing settings at this
 * Override. Empty while the Session runs.
 */
export const SessionTimesOverridden = makeEvent("SessionTimesOverridden.v1", {
  sessionId: SessionId,
  reason: OverrideReason,
  changes: Schema.NonEmptyArray(OverriddenTime),
  repriced: Schema.OptionFromNullOr(
    Schema.Struct({
      minutes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      billedMinutes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      tableTime: Rupiah,
      settings: PricingSettings,
    })
  ),
});

export type SessionTimesOverridden = typeof SessionTimesOverridden.Type;

/**
 * A Member added an Order to a Bill, at `occurredAt` by the server clock:
 * `quantity` of the Menu item `menuItemId`, with an optional `note`. `name`
 * and `unitPrice` are copied from the Menu item then, so editing or
 * archiving it later never changes the Order. `sessionId` is the Session
 * whose Bill it is, and empty for a Counter sale.
 */
export const OrderAdded = makeEvent("OrderAdded.v1", {
  orderId: OrderId,
  billId: BillId,
  sessionId: Schema.OptionFromNullOr(SessionId),
  menuItemId: MenuItemId,
  name: MenuItemName,
  unitPrice: Rupiah,
  quantity: OrderQuantity,
  note: Schema.OptionFromNullOr(OrderNote),
});

export type OrderAdded = typeof OrderAdded.Type;

/**
 * A Member voided an Order before its Bill was paid, with a `reason`. The
 * Order stays on record and isn't billed. `menuItemId`, `name`, `unitPrice`
 * and `quantity` are the Order's, so a report takes it back out without
 * reading the Order.
 */
export const OrderVoided = makeEvent("OrderVoided.v1", {
  orderId: OrderId,
  billId: BillId,
  sessionId: Schema.OptionFromNullOr(SessionId),
  menuItemId: MenuItemId,
  name: MenuItemName,
  unitPrice: Rupiah,
  quantity: OrderQuantity,
  reason: VoidReason,
});

export type OrderVoided = typeof OrderVoided.Type;

/**
 * A Member started a Counter sale, at `occurredAt` by the server clock: the
 * Bill `billId`, with no Table or Session, for Orders sold at the counter.
 * `label` is the optional name staff gave it, such as "Bar, Budi".
 */
export const CounterSaleStarted = makeEvent("CounterSaleStarted.v1", {
  billId: BillId,
  label: Schema.OptionFromNullOr(CounterSaleLabel),
});

export type CounterSaleStarted = typeof CounterSaleStarted.Type;

/**
 * A Member cancelled a Counter sale before it was paid, when it had no
 * Orders or only voided ones, so it owes nothing. It leaves the "Awaiting
 * payment" list, and its Bill and Orders stay on record. `label` is the
 * Counter sale's, so a report names it without reading the Bill.
 */
export const CounterSaleCancelled = makeEvent("CounterSaleCancelled.v1", {
  billId: BillId,
  label: Schema.OptionFromNullOr(CounterSaleLabel),
});

export type CounterSaleCancelled = typeof CounterSaleCancelled.Type;

/**
 * A Member gave a discount on an unpaid Bill, or changed it, at
 * `occurredAt` by the server clock, with a `reason`. `discount` is the new
 * one as given, a percentage in basis points or an amount in rupiah, and
 * `previous` the one it replaced, empty when the Bill had none. Pricing
 * caps an amount at the subtotal (P9), so the Bill's discount Line may take
 * off less. `sessionId` is the Session whose Bill it is, and empty for a
 * Counter sale.
 */
export const DiscountApplied = makeEvent("DiscountApplied.v1", {
  billId: BillId,
  sessionId: Schema.OptionFromNullOr(SessionId),
  discount: Discount,
  previous: Schema.OptionFromNullOr(Discount),
  reason: DiscountReason,
});

export type DiscountApplied = typeof DiscountApplied.Type;

/**
 * A Member took the discount off an unpaid Bill, at `occurredAt` by the
 * server clock, with a `reason`. `previous` is the discount it had.
 */
export const DiscountRemoved = makeEvent("DiscountRemoved.v1", {
  billId: BillId,
  sessionId: Schema.OptionFromNullOr(SessionId),
  previous: Discount,
  reason: DiscountReason,
});

export type DiscountRemoved = typeof DiscountRemoved.Type;

/**
 * A Member made an Override of an Order on an unpaid Bill, at `occurredAt`
 * by the server clock, with a `reason`: `unitPrice` and `quantity` are the
 * new ones in force. `recorded` is the price and quantity the Order copied
 * when it was added, which never change, and `previous` the ones in force
 * before, as copied or as an earlier Override left them. `menuItemId` and
 * `name` are the Order's, so a report reads it without the Order.
 * `sessionId` is the Session whose Bill it is, and empty for a Counter
 * sale.
 */
export const OrderOverridden = makeEvent("OrderOverridden.v1", {
  orderId: OrderId,
  billId: BillId,
  sessionId: Schema.OptionFromNullOr(SessionId),
  menuItemId: MenuItemId,
  name: MenuItemName,
  recorded: OrderPrice,
  previous: OrderPrice,
  unitPrice: MenuItemPrice,
  quantity: OrderQuantity,
  reason: OverrideReason,
});

export type OrderOverridden = typeof OrderOverridden.Type;

/**
 * A Member made an Override of a Line of a stopped Session's unpaid Bill,
 * at `occurredAt` by the server clock, with a `reason`: `line` names the
 * table time of one Segment, the Package or the Minimum charge, and
 * `amount` is the new one in force. 0 on the Minimum charge skips it.
 * `recorded` is what pricing worked out for the Line then, and `previous`
 * the amount in force before. An Override of the Session's times that
 * prices table time again drops every Line Override made before it.
 */
export const LineOverridden = makeEvent("LineOverridden.v1", {
  billId: BillId,
  sessionId: SessionId,
  line: LineRef,
  recorded: Rupiah,
  previous: Rupiah,
  amount: LineAmount,
  reason: OverrideReason,
});

export type LineOverridden = typeof LineOverridden.Type;

/**
 * A Member closed a Bill at `occurredAt` by the server clock: the Payments
 * they recorded, and what happened to any difference from the total. Its
 * Lines are kept as they were paid, and only a Correction adds to it.
 * `sessionId` is the Session whose Bill it is, and empty for a Counter sale.
 *
 * It carries what the reports need, so a Handler reads no other row:
 * `businessDay` is the Business day the Bill closed, by the Venue's time
 * zone and cutoff then. `sales` are table time (with the Package and the
 * Minimum charge) and food and drinks after the discount, split as pricing
 * splits it (P9), and `discount` what it took off. `serviceCharge`, `tax`
 * (already inside the total when `taxIncluded`, P10) and `rounding` (which
 * may take away) complete the `total`. `orders` are the billed Orders at
 * their price in force. Each Payment copies its Payment method's name.
 * `change` went back to the customer and `tip` stayed as a Tip. A Bill paid
 * short keeps the rest as a `balanceOwed` under the customer's name, or
 * gives it up as a `writeOff`. The Payments less change and Tip, plus the
 * Balance owed or Write-off, come to the total. A Bill with a Balance owed
 * counts as closed.
 *
 * Written until #103, which writes `BillPaid.v2` with the Receipt.
 */
const billPaidFields = {
  billId: BillId,
  sessionId: Schema.OptionFromNullOr(SessionId),
  businessDay: BusinessDay,
  sales: Schema.Struct({ tableTime: Rupiah, foodAndDrinks: Rupiah }),
  discount: Rupiah,
  serviceCharge: Rupiah,
  tax: Rupiah,
  taxIncluded: Schema.Boolean,
  rounding: Schema.Int,
  total: Rupiah,
  orders: Schema.Array(
    Schema.Struct({
      orderId: OrderId,
      menuItemId: MenuItemId,
      name: MenuItemName,
      unitPrice: Rupiah,
      quantity: OrderQuantity,
    })
  ),
  payments: Schema.Array(
    Schema.Struct({
      paymentId: PaymentId,
      method: PaymentMethodName,
      amount: PaymentAmount,
    })
  ),
  change: Rupiah,
  tip: Rupiah,
  balanceOwed: Schema.OptionFromNullOr(
    Schema.Struct({
      balanceOwedId: BalanceOwedId,
      customerName: CustomerName,
      note: Schema.OptionFromNullOr(BalanceOwedNote),
      amount: Rupiah,
    })
  ),
  writeOff: Schema.OptionFromNullOr(
    Schema.Struct({ amount: Rupiah, reason: WriteOffReason })
  ),
};

export const BillPaidV1 = makeEvent("BillPaid.v1", billPaidFields);

export type BillPaidV1 = typeof BillPaidV1.Type;

/**
 * A Member closed a Bill, as `BillPaid.v1` says, with what its Receipt
 * keeps (#103). `receipt.token` is the Receipt's link, made at close and
 * kept on the Bill, so a repeat of this Event finds the same Receipt.
 * `receipt.venue` is the Venue's Receipt details from its settings then,
 * `receipt.timeZone` the Venue's time zone for showing times, and
 * `receipt.lines` the paid Lines as the Receipt prints them, so the
 * `receipts` Handler reads no other row.
 */
export const BillPaid = makeEvent("BillPaid.v2", {
  ...billPaidFields,
  receipt: Schema.Struct({
    token: ReceiptToken,
    venue: ReceiptVenue,
    timeZone: Schema.TimeZoneNamedFromString,
    lines: Schema.Array(ReceiptLine),
  }),
});

export type BillPaid = typeof BillPaid.Type;

/**
 * A Member recorded a Payment for a Balance owed at `occurredAt` by the
 * server clock: part of it, or all that was left. The paid Bill never
 * changes: the collection adds to its history. `businessDay` is the
 * Business day it was paid, by the Venue's time zone and cutoff then, which
 * reports show as collected that day, not as new sales (the owner decided
 * so on 12 December 2026). The Payment copies its Payment method's name,
 * and `left` is what the customer still owes after it: 0 settles the
 * Balance owed. `sessionId` is the Session whose Bill it is, and empty for
 * a Counter sale.
 */
export const BalanceOwedCollected = makeEvent("BalanceOwedCollected.v1", {
  balanceOwedId: BalanceOwedId,
  billId: BillId,
  sessionId: Schema.OptionFromNullOr(SessionId),
  businessDay: BusinessDay,
  paymentId: PaymentId,
  method: PaymentMethodName,
  amount: PaymentAmount,
  left: Rupiah,
});

export type BalanceOwedCollected = typeof BalanceOwedCollected.Type;

/**
 * A Member gave up what was left of a Balance owed, `amount`, with a
 * reason, at `occurredAt` by the server clock. It settles the Balance owed.
 * `businessDay` is the Business day of the Write-off, as for a collection,
 * and the paid Bill never changes.
 */
export const BalanceOwedWrittenOff = makeEvent("BalanceOwedWrittenOff.v1", {
  balanceOwedId: BalanceOwedId,
  billId: BillId,
  sessionId: Schema.OptionFromNullOr(SessionId),
  businessDay: BusinessDay,
  amount: Rupiah,
  reason: WriteOffReason,
});

export type BalanceOwedWrittenOff = typeof BalanceOwedWrittenOff.Type;

/**
 * A Member corrected a paid Bill at `occurredAt` by the server clock, with
 * a reason (ADR 0009). The paid Lines and Payments never change: the
 * Correction adds to the Bill. `correction` is a refund, an extra Payment,
 * a change of Payment method of one Payment, or a price fix, with each
 * Payment method's name as the Venue spelled it then and every amount.
 *
 * It carries what the reports need, so a Handler reads no other row:
 * `businessDay` is the Business day the Correction counts toward, as the
 * "Corrections count toward" Venue setting said then: the day it was made,
 * by the Venue's time zone and cutoff, or `billBusinessDay`, the day the
 * Bill closed. `total` is what the Bill comes to after it. `sessionId` is
 * the Session whose Bill it is, and empty for a Counter sale.
 */
export const BillCorrected = makeEvent("BillCorrected.v1", {
  correctionId: CorrectionId,
  billId: BillId,
  sessionId: Schema.OptionFromNullOr(SessionId),
  businessDay: BusinessDay,
  billBusinessDay: BusinessDay,
  correction: Correction,
  reason: CorrectionReason,
  total: Rupiah,
});

export type BillCorrected = typeof BillCorrected.Type;

/** Every Event a Venue writes. */
export const VenueEvent = Schema.Union([
  VenueCreatedV1,
  VenueCreated,
  DemoVenueCreated,
  VenueSettingsChanged,
  MemberInvitedV1,
  MemberInvited,
  InviteRevoked,
  MemberJoined,
  RoleSaved,
  RoleDeleted,
  MemberRoleChanged,
  MemberRemoved,
  OwnerHandedOver,
  VenueDeleted,
  TableTypeSaved,
  TableTypeArchived,
  TableSaved,
  TableArchived,
  TablesReordered,
  PackageSaved,
  PackageArchived,
  MenuCategorySaved,
  MenuCategoryArchived,
  MenuCategoriesReordered,
  MenuItemSaved,
  MenuItemArchived,
  MenuItemsReordered,
  MenuItemAvailabilityChanged,
  RateRulesChanged,
  SpecialDateSaved,
  SpecialDateRemoved,
  SessionStarted,
  SessionStopped,
  TableReserved,
  TableReservationCleared,
  SessionMoved,
  SessionTimesOverridden,
  OrderAdded,
  OrderVoided,
  CounterSaleStarted,
  CounterSaleCancelled,
  DiscountApplied,
  DiscountRemoved,
  OrderOverridden,
  LineOverridden,
  BillPaidV1,
  BillPaid,
  BalanceOwedCollected,
  BalanceOwedWrittenOff,
  BillCorrected,
]);

export type VenueEvent = typeof VenueEvent.Type;
