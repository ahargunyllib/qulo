import { Schema, SchemaTransformation } from "effect";

import type { ActionOf } from "./policy.ts";

/**
 * The most characters a Counter sale's label holds. It fits on a row of the
 * "Awaiting payment" list, and is enough for a place and a name, such as
 * "Bar, Budi".
 */
export const counterSaleLabelMaxLength = 40;

/** A Counter sale's label for staff, such as "Bar, Budi". */
export const CounterSaleLabel = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(counterSaleLabelMaxLength)
).pipe(Schema.brand("CounterSaleLabel"));

export type CounterSaleLabel = typeof CounterSaleLabel.Type;

/** A Counter sale's label as a person types it: trimmed on decode. */
export const CounterSaleLabelInput = Schema.String.pipe(
  Schema.decodeTo(CounterSaleLabel, SchemaTransformation.trim())
);

/** What a Member sends to start a Counter sale: an optional label. */
export const CounterSaleInput = Schema.Struct({
  label: Schema.OptionFromOptionalNullOr(CounterSaleLabelInput, {
    onNoneEncoding: null,
  }),
});

export type CounterSaleInput = typeof CounterSaleInput.Type;

/**
 * Whether a Counter sale with these Orders can be cancelled: when it has
 * none, or every one is voided. A Counter sale with an Order that is still
 * billed has to be paid, or its Orders voided first.
 */
export const counterSaleCancellable = (
  orders: readonly { readonly voided: boolean }[]
) => orders.every((order) => order.voided);

/**
 * The `can()` action for starting a Counter sale. It needs `add-orders`, as
 * a Counter sale is only a Bill for Orders, so the web app shows it to
 * whoever `canAddOrders` allows.
 */
export const startCounterSale: ActionOf<"StartCounterSale"> = {
  _tag: "StartCounterSale",
};

/** The `can()` action for cancelling a Counter sale whose Bill may be paid. */
export const cancelCounterSale = (
  billPaid: boolean
): ActionOf<"CancelCounterSale"> => ({ _tag: "CancelCounterSale", billPaid });
