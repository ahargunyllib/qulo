import { Option, Schema, SchemaTransformation } from "effect";

import { MenuItemId, MenuItemName, MenuItemPrice } from "./menu.ts";
import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import type { Order } from "./pricing/bill.ts";
import { Rupiah } from "./pricing/money.ts";
import { Timestamp, UserId } from "./user.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

/**
 * What a Session or a Counter sale owes. Every Session has exactly one Bill,
 * opened when it starts, and its Orders belong to the Bill, so a Counter
 * sale, a Bill with no Session, holds Orders the same way.
 */
export const BillId = Schema.String.pipe(Schema.brand("BillId"));

export type BillId = typeof BillId.Type;

/** One Menu item, with a quantity and an optional note, on a Bill. */
export const OrderId = Schema.String.pipe(Schema.brand("OrderId"));

export type OrderId = typeof OrderId.Type;

/**
 * The limits of an Order: its quantity, the characters of its note, and
 * the characters of the reason it was voided. A quantity above 99 is a
 * typing mistake on a tablet; a note fits a line such as "No sugar, extra
 * ice"; a reason fits a sentence such as "Customer changed their mind".
 */
export const orderLimits = { quantity: 99, note: 100, voidReason: 200 };

/** How many of the Menu item an Order holds: a whole number from 1 to 99. */
export const OrderQuantity = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: orderLimits.quantity })
);

export type OrderQuantity = typeof OrderQuantity.Type;

/** A note on an Order for the kitchen or the bar, such as "No sugar". */
export const OrderNote = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(orderLimits.note)
).pipe(Schema.brand("OrderNote"));

export type OrderNote = typeof OrderNote.Type;

/** An Order's note as a person types it: trimmed on decode. */
export const OrderNoteInput = Schema.String.pipe(
  Schema.decodeTo(OrderNote, SchemaTransformation.trim())
);

/** Why a Member voided an Order, in their own words. */
export const VoidReason = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(orderLimits.voidReason)
).pipe(Schema.brand("VoidReason"));

export type VoidReason = typeof VoidReason.Type;

/** A void's reason as a person types it: trimmed on decode. */
export const VoidReasonInput = Schema.String.pipe(
  Schema.decodeTo(VoidReason, SchemaTransformation.trim())
);

/**
 * What a Member sends to add an Order: one available Menu item, a quantity
 * and an optional note.
 */
export const OrderInput = Schema.Struct({
  menuItemId: MenuItemId,
  quantity: OrderQuantity,
  note: Schema.OptionFromOptionalNullOr(OrderNoteInput, {
    onNoneEncoding: null,
  }),
});

export type OrderInput = typeof OrderInput.Type;

/**
 * What an Order charges for: its price each and its quantity. An Order
 * copies them when it is added, and an Override of the Order puts new ones
 * in their place.
 */
export const OrderPrice = Schema.Struct({
  unitPrice: MenuItemPrice,
  quantity: OrderQuantity,
});

export type OrderPrice = typeof OrderPrice.Type;

/** Whether two Order prices are the same. */
export const sameOrderPrice = (a: OrderPrice, b: OrderPrice) =>
  a.unitPrice === b.unitPrice && a.quantity === b.quantity;

/**
 * An Order's price in force: the newest Override's, or the one copied when
 * it was added. `recorded` is the copied one when the price in force
 * differs from it, so the Bill marks the Order as changed.
 */
export const orderPriceInForce = (
  copied: OrderPrice,
  override: Option.Option<OrderPrice>
) => {
  const inForce = Option.getOrElse(override, () => copied);

  return {
    ...inForce,
    recorded: sameOrderPrice(inForce, copied)
      ? Option.none<OrderPrice>()
      : Option.some(copied),
  };
};

/** Who voided an Order, when by the server clock, and why. */
export const OrderVoid = Schema.Struct({
  voidedAt: Timestamp,
  voidedBy: UserId,
  reason: VoidReason,
});

/**
 * An Order on a Bill. `name` and `unitPrice` are the Menu item's when the
 * Order was added, so editing or archiving the Menu item later never
 * changes it. `unitPrice` and `quantity` are the ones in force, after any
 * Override of the Order, and `recorded` the ones it copied, when an
 * Override changed them. `amount` is the quantity times the price. A voided
 * Order stays on record, with who voided it and why, and isn't billed.
 */
export const OrderView = Schema.Struct({
  orderId: OrderId,
  menuItemId: MenuItemId,
  name: MenuItemName,
  unitPrice: Rupiah,
  quantity: OrderQuantity,
  recorded: Schema.OptionFromNullOr(OrderPrice),
  amount: Rupiah,
  note: Schema.OptionFromNullOr(OrderNote),
  addedAt: Timestamp,
  addedBy: UserId,
  voided: Schema.OptionFromNullOr(OrderVoid),
});

export type OrderView = typeof OrderView.Type;

/** An Order as the pricing engine prices it on the Bill, at its price in force. */
export const pricedOrder = (order: OrderView): Order => ({
  label: order.name,
  quantity: order.quantity,
  unitPrice: order.unitPrice,
  voided: Option.isSome(order.voided),
});

/**
 * Food and drinks: what the Orders that aren't voided cost, in whole
 * rupiah, before discount, service charge and tax. The pricing engine adds
 * the same amount to the Bill.
 */
export const ordersTotal = (orders: readonly Order[]) => {
  let total = 0;

  for (const order of orders) {
    if (!order.voided) {
      total += order.quantity * order.unitPrice;
    }
  }

  return total;
};

/** The `can()` action for adding an Order to a Bill that may be paid. */
export const addOrder = (billPaid: boolean): ActionOf<"AddOrder"> => ({
  _tag: "AddOrder",
  billPaid,
});

/** The `can()` action for voiding an Order on a Bill that may be paid. */
export const voidOrder = (billPaid: boolean): ActionOf<"VoidOrder"> => ({
  _tag: "VoidOrder",
  billPaid,
});

/**
 * Whether a Membership may add Orders. The web app uses it only to choose
 * what to show. The VenueObject checks again, with the Bill.
 */
export const canAddOrders = (membership: Membership) =>
  can(actorOfMembership(membership), addOrder(false), { demo: false }).allowed;

/** Whether a Membership may void Orders, as `canAddOrders` does. */
export const canVoidOrders = (membership: Membership) =>
  can(actorOfMembership(membership), voidOrder(false), { demo: false }).allowed;
