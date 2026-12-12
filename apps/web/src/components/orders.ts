import type { BillOrders, VenueMenu } from "@qulo/api";
import type { MenuItem, OrderView } from "@qulo/domain";
import {
  BillId,
  MenuItemId,
  OrderId,
  OrderNoteInput,
  orderLimits,
  SessionId,
  VenueId,
  VoidReasonInput,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ListMenu, SetMenuItemAvailability } from "../api/menu.ts";
import {
  AddCounterSaleOrder,
  AddOrder,
  GetCounterSaleOrders,
  GetSessionOrders,
  VoidOrder,
} from "../api/orders.ts";
import { rupiahText } from "./rate-windows.ts";

const failedText =
  "That didn’t go through. Check your internet connection and try again.";

const decodeNote = Schema.decodeUnknownOption(OrderNoteInput);
const decodeReason = Schema.decodeUnknownOption(VoidReasonInput);

const decodeDenial = Schema.decodeUnknownOption(
  Schema.Struct({ _tag: Schema.Literal("NotAllowed"), reason: Schema.String })
);

/** A refusal by its error, in plain words. `name` is the Menu item's. */
const problemText = (failure: { readonly _tag: string }, name: string) => {
  if (
    Option.exists(
      decodeDenial(failure),
      (denied) => denied.reason === "bill-paid"
    )
  ) {
    return "This Bill is paid. Only a Correction can change it now.";
  }

  switch (failure._tag) {
    case "NotAllowed": {
      return "Your Role can’t do that. Ask your Venue’s Owner.";
    }

    case "MenuItemSoldOut": {
      return `${name} is sold out. Pick something else, or mark it available when it’s back.`;
    }

    case "MenuItemNotFound": {
      return `${name} is no longer on the Menu.`;
    }

    case "SessionNotFound": {
      return "This Session is gone. Reload the Board.";
    }

    case "CounterSaleNotFound": {
      return "This Counter sale is gone: someone cancelled it.";
    }

    case "OrderNotFound": {
      return "This Order is gone. Reload the Board.";
    }

    case "OrderAlreadyVoided": {
      return "Someone already voided this Order.";
    }

    case "InvalidRequest": {
      return `Check the quantity, from 1 to ${orderLimits.quantity}, and keep the note to ${orderLimits.note} characters.`;
    }

    default: {
      return failedText;
    }
  }
};

/** The label of the button that flips a Menu item's availability. */
const flipText = (item: MenuItem, saving: boolean) => {
  if (saving) {
    return "Saving…";
  }

  return item.available ? "Mark sold out" : "Mark available";
};

/** A quantity as typed, if it is a whole number from 1 to 99. */
const quantityOf = (typed: string) => {
  const value = Number(typed.trim());

  return Number.isInteger(value) && value >= 1 && value <= orderLimits.quantity
    ? Option.some(value)
    : Option.none();
};

/** The quantity one step up or down from what was typed, kept from 1 to 99. */
const stepped = (typed: string, by: number) =>
  String(
    Math.min(
      orderLimits.quantity,
      Math.max(1, Option.getOrElse(quantityOf(typed), () => 1) + by)
    )
  );

export const OrdersMessage = UiSchema.TaggedEnum({
  PickedItem: { menuItemId: Schema.String },
  PressedCancelPick: {},
  ChangedQuantity: { value: Schema.String },
  PressedStep: { by: Schema.Finite },
  ChangedNote: { value: Schema.String },
  PressedAdd: { name: Schema.String },
  Added: { text: Schema.String },
  NotAdded: { text: Schema.String },
  PressedVoid: { orderId: Schema.String },
  ChangedReason: { value: Schema.String },
  PressedCancelVoid: {},
  ConfirmedVoid: { name: Schema.String },
  Voided: { text: Schema.String },
  NotVoided: { text: Schema.String },
  PressedAvailability: {
    menuItemId: Schema.String,
    name: Schema.String,
    available: Schema.Boolean,
  },
  Marked: { text: Schema.String },
  NotMarked: { text: Schema.String },
});

const Message = OrdersMessage;

/** Whose Orders the panel shows: a Session's Bill, or a Counter sale. */
export const OrdersOf = Schema.Union([
  Schema.TaggedStruct("Session", { sessionId: Schema.String }),
  Schema.TaggedStruct("CounterSale", { billId: Schema.String }),
]);

export type OrdersOf = typeof OrdersOf.Type;

/** The id of the Session or Counter sale whose Orders the panel shows. */
const idOf = (bill: OrdersOf) =>
  bill._tag === "Session" ? bill.sessionId : bill.billId;

/**
 * The Orders on a Bill, opened from a Playing Table's card, a Session
 * awaiting payment, or an open Counter sale. Every Member who may see the Board sees them,
 * voided ones struck through with why. A Member with `add-orders` picks an
 * available Menu item, a quantity and an optional note. Sold-out Menu items
 * are marked, and a Member with `set-menu-availability` flips one from here.
 * A Member with `void-orders` voids an Order with a reason.
 */
export const OrdersPanelNoDeps = Html.component({
  name: "OrdersPanel",
  props: Schema.Struct({
    venueId: Schema.String,
    bill: OrdersOf,
    canAdd: Schema.Boolean,
    canVoid: Schema.Boolean,
    canSetAvailability: Schema.Boolean,
  }),
  model: Schema.Struct({
    /** The Menu item picked to order. */
    picked: Schema.NullOr(Schema.String),
    quantity: Schema.String,
    note: Schema.String,
    adding: Schema.Boolean,
    /** The Order whose void form is open. */
    voiding: Schema.NullOr(Schema.String),
    reason: Schema.String,
    confirming: Schema.Boolean,
    /** The Menu item being marked sold out or available. */
    marking: Schema.NullOr(Schema.String),
    problem: Schema.NullOr(Schema.String),
    notice: Schema.NullOr(Schema.String),
  }),
  message: OrdersMessage,
  queries: {
    // Only the query of the panel's kind of Bill runs.
    sessionOrders: {
      query: GetSessionOrders,
      args: ($) =>
        $.props.bill._tag === "Session"
          ? {
              params: {
                venueId: VenueId.make($.props.venueId),
                sessionId: SessionId.make($.props.bill.sessionId),
              },
            }
          : undefined,
    },
    counterSaleOrders: {
      query: GetCounterSaleOrders,
      args: ($) =>
        $.props.bill._tag === "CounterSale"
          ? {
              params: {
                venueId: VenueId.make($.props.venueId),
                billId: BillId.make($.props.bill.billId),
              },
            }
          : undefined,
    },
    menu: {
      query: ListMenu,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({
    picked: null,
    quantity: "1",
    note: "",
    adding: false,
    voiding: null,
    reason: "",
    confirming: false,
    marking: null,
    problem: null,
    notice: null,
  }),
  update: {
    PickedItem: ($, { menuItemId }) =>
      $.evolve({
        picked: menuItemId,
        quantity: "1",
        note: "",
        voiding: null,
        problem: null,
        notice: null,
      }),
    PressedCancelPick: ($) => $.evolve({ picked: null, problem: null }),
    ChangedQuantity: ($, { value }) =>
      $.evolve({ quantity: value, problem: null }),
    PressedStep: ($, { by }) =>
      $.evolve({ quantity: stepped($.model.quantity, by), problem: null }),
    ChangedNote: ($, { value }) => $.evolve({ note: value, problem: null }),
    PressedAdd: ($, { name }) => {
      const { picked } = $.model;

      if ($.model.adding || picked === null) {
        return $.model;
      }

      const quantity = quantityOf($.model.quantity);

      if (Option.isNone(quantity)) {
        return $.evolve({
          problem: `Enter a quantity from 1 to ${orderLimits.quantity}.`,
        });
      }

      const typed = $.model.note.trim();
      const note = typed === "" ? Option.none() : decodeNote(typed);

      if (typed !== "" && Option.isNone(note)) {
        return $.evolve({
          problem: `Keep the note to ${orderLimits.note} characters.`,
        });
      }

      const venueId = VenueId.make($.props.venueId);

      const payload = {
        menuItemId: MenuItemId.make(picked),
        quantity: quantity.value,
        note,
      };

      const answered = Command.match({
        onSuccess: () =>
          Message.Added({ text: `Added ${quantity.value} × ${name}.` }),
        onFailure: (failure: { readonly _tag: string }) =>
          Message.NotAdded({ text: problemText(failure, name) }),
      });

      return $.evolve({ adding: true, problem: null, notice: null }).run(
        $.props.bill._tag === "Session"
          ? AddOrder.make({
              params: {
                venueId,
                sessionId: SessionId.make($.props.bill.sessionId),
              },
              payload,
            }).pipe(answered)
          : AddCounterSaleOrder.make({
              params: { venueId, billId: BillId.make($.props.bill.billId) },
              payload,
            }).pipe(answered)
      );
    },
    Added: ($, { text }) =>
      $.evolve({ adding: false, picked: null, note: "", notice: text }),
    NotAdded: ($, { text }) => $.evolve({ adding: false, problem: text }),
    PressedVoid: ($, { orderId }) =>
      $.evolve({
        voiding: orderId,
        reason: "",
        picked: null,
        problem: null,
        notice: null,
      }),
    ChangedReason: ($, { value }) => $.evolve({ reason: value, problem: null }),
    PressedCancelVoid: ($) => $.evolve({ voiding: null, problem: null }),
    ConfirmedVoid: ($, { name }) => {
      const { voiding } = $.model;

      if ($.model.confirming || voiding === null) {
        return $.model;
      }

      const reason = decodeReason($.model.reason);

      if (Option.isNone(reason)) {
        return $.evolve({
          problem: `Write why, in up to ${orderLimits.voidReason} characters. Qulo keeps the reason.`,
        });
      }

      return $.evolve({ confirming: true, problem: null, notice: null }).run(
        VoidOrder.make({
          params: {
            venueId: VenueId.make($.props.venueId),
            orderId: OrderId.make(voiding),
          },
          payload: { reason: reason.value },
        }).pipe(
          Command.match({
            onSuccess: () =>
              Message.Voided({
                text: `Voided ${name}. It stays on the Bill, struck through, and isn’t billed.`,
              }),
            onFailure: (failure) =>
              Message.NotVoided({ text: problemText(failure, name) }),
          })
        )
      );
    },
    Voided: ($, { text }) =>
      $.evolve({ confirming: false, voiding: null, reason: "", notice: text }),
    NotVoided: ($, { text }) => $.evolve({ confirming: false, problem: text }),
    PressedAvailability: ($, { menuItemId, name, available }) =>
      $.model.marking === null
        ? $.evolve({ marking: menuItemId, problem: null, notice: null }).run(
            SetMenuItemAvailability.make({
              params: {
                venueId: VenueId.make($.props.venueId),
                menuItemId: MenuItemId.make(menuItemId),
              },
              payload: { available },
            }).pipe(
              Command.match({
                onSuccess: () =>
                  Message.Marked({
                    text: available
                      ? `${name} is available again.`
                      : `${name} is sold out until you mark it available.`,
                  }),
                onFailure: (failure) =>
                  Message.NotMarked({ text: problemText(failure, name) }),
              })
            )
          )
        : $.model,
    Marked: ($, { text }) =>
      $.evolve({
        marking: null,
        // A Menu item that just sold out can't be ordered.
        picked: null,
        notice: text,
      }),
    NotMarked: ($, { text }) => $.evolve({ marking: null, problem: text }),
  },
  view: (h, model) => {
    const formId = `order-${idOf(h.props.bill)}`;

    const orderView = (order: OrderView) => {
      const voided = Option.getOrUndefined(order.voided);
      const open = model.voiding === order.orderId;

      return h.li
        .class("order-row")
        .attr("data-voided", voided === undefined ? undefined : "true")
        .children(
          h.div
            .class("order-head")
            .children(
              h.span
                .class("order-name")
                .children(`${order.quantity} × ${order.name}`),
              h.span
                .class("money order-amount")
                .children(
                  voided === undefined
                    ? rupiahText(order.amount)
                    : h.span
                        .attr(
                          "aria-label",
                          `${rupiahText(order.amount)}, not billed`
                        )
                        .children(rupiahText(order.amount))
                )
            ),
          Option.match(order.note, {
            onNone: () => null,
            onSome: (note) => h.p.class("muted order-note").children(note),
          }),
          Option.match(order.recorded, {
            onNone: () => null,
            onSome: (copied) =>
              h.p
                .class("muted order-note")
                .children(
                  `Changed from ${copied.quantity} × ${rupiahText(copied.unitPrice)}`
                ),
          }),
          voided === undefined
            ? null
            : h.p
                .class("muted order-void-reason")
                .children(`Voided: “${voided.reason}”`),
          voided === undefined && h.props.canVoid && !open
            ? h.button
                .class("button button-quiet order-void")
                .attrs({
                  type: "button",
                  "aria-label": `Void ${order.quantity} × ${order.name}`,
                })
                .on("click", Message.PressedVoid({ orderId: order.orderId }))
                .children("Void")
            : null,
          open ? voidForm(order) : null
        );
    };

    const voidForm = (order: OrderView) => {
      const reasonId = `void-${order.orderId}`;

      return h.form
        .class("stack-tight order-void-form")
        .attrs({ novalidate: "", "aria-label": `Void ${order.name}` })
        .on("submit", Message.ConfirmedVoid({ name: order.name }), {
          preventDefault: true,
        })
        .children(
          h.label
            .class("field-label")
            .attr("for", reasonId)
            .children(`Why void ${order.quantity} × ${order.name}?`),
          h.input
            .class("input")
            .attrs({
              id: reasonId,
              type: "text",
              maxlength: String(orderLimits.voidReason),
              placeholder: "Customer changed their mind",
              autocomplete: "off",
              disabled: model.confirming ? "" : undefined,
            })
            .value(model.reason)
            .on("input", ({ value }) => Message.ChangedReason({ value })),
          h.div.class("order-form-actions").children(
            h.button
              .class("button button-danger")
              .attrs({
                type: "submit",
                disabled: model.confirming ? "" : undefined,
              })
              .children(model.confirming ? "Voiding…" : "Void Order"),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedCancelVoid())
              .children("Keep it")
          )
        );
    };

    const ordersView = (bill: BillOrders) =>
      h.div
        .class("stack-tight")
        .children(
          bill.orders.length === 0
            ? h.p.class("muted").children("No Orders yet.")
            : h.ul.class("order-list").children(...bill.orders.map(orderView)),
          h.p
            .class("board-line-head board-total")
            .children(
              h.span.children("Food and drinks"),
              h.span.class("money").children(rupiahText(bill.total))
            )
        );

    const addForm = (item: MenuItem) => {
      const quantityId = `${formId}-quantity`;
      const noteId = `${formId}-note`;
      const disabled = model.adding ? "" : undefined;
      const quantity = Option.getOrElse(quantityOf(model.quantity), () => 1);

      return h.form
        .class("stack-tight order-form")
        .attrs({ novalidate: "", "aria-label": `Order ${item.name}` })
        .on("submit", Message.PressedAdd({ name: item.name }), {
          preventDefault: true,
        })
        .children(
          h.p
            .class("order-picked")
            .children(
              h.span.children(item.name),
              h.span.class("money").children(`${rupiahText(item.price)} each`)
            ),
          h.label
            .class("field-label")
            .attr("for", quantityId)
            .children("Quantity"),
          h.div.class("order-stepper").children(
            h.button
              .class("button button-quiet")
              .attrs({
                type: "button",
                "aria-label": "One fewer",
                disabled: disabled ?? (quantity <= 1 ? "" : undefined),
              })
              .on("click", Message.PressedStep({ by: -1 }))
              .children("−"),
            h.input
              .class("input order-quantity")
              .attrs({
                id: quantityId,
                type: "number",
                inputmode: "numeric",
                min: "1",
                max: String(orderLimits.quantity),
                step: "1",
                disabled,
              })
              .value(model.quantity)
              .on("input", ({ value }) => Message.ChangedQuantity({ value })),
            h.button
              .class("button button-quiet")
              .attrs({
                type: "button",
                "aria-label": "One more",
                disabled:
                  disabled ??
                  (quantity >= orderLimits.quantity ? "" : undefined),
              })
              .on("click", Message.PressedStep({ by: 1 }))
              .children("+")
          ),
          h.label
            .class("field-label")
            .attr("for", noteId)
            .children("Note (optional)"),
          h.input
            .class("input")
            .attrs({
              id: noteId,
              type: "text",
              maxlength: String(orderLimits.note),
              placeholder: "No sugar",
              autocomplete: "off",
              disabled,
            })
            .value(model.note)
            .on("input", ({ value }) => Message.ChangedNote({ value })),
          h.div.class("order-form-actions").children(
            h.button
              .class("button button-primary")
              .attrs({ type: "submit", disabled })
              .children(
                model.adding
                  ? "Adding…"
                  : `Add ${quantity} × ${item.name} · ${rupiahText(
                      quantity * item.price
                    )}`
              ),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedCancelPick())
              .children("Cancel")
          )
        );
    };

    const itemView = (item: MenuItem) => {
      const marking = model.marking === item.id;

      return h.li.class("order-menu-item").children(
        h.button
          .class("button button-quiet order-pick")
          .attrs({
            type: "button",
            disabled: item.available ? undefined : "",
            "aria-pressed": model.picked === item.id ? "true" : "false",
            "aria-label": item.available
              ? `${item.name}, ${rupiahText(item.price)}`
              : `${item.name}, sold out`,
          })
          .on("click", Message.PickedItem({ menuItemId: item.id }))
          .children(
            h.span.class("order-pick-name").children(item.name),
            item.available
              ? h.span.class("money").children(rupiahText(item.price))
              : h.span.class("menu-sold-out").children("Sold out")
          ),
        h.props.canSetAvailability
          ? h.button
              .class("button button-quiet order-flip")
              .attrs({
                type: "button",
                "aria-label": item.available
                  ? `Mark ${item.name} sold out`
                  : `Mark ${item.name} available`,
                disabled: model.marking === null ? undefined : "",
              })
              .on(
                "click",
                Message.PressedAvailability({
                  menuItemId: item.id,
                  name: item.name,
                  available: !item.available,
                })
              )
              .children(flipText(item, marking))
          : null
      );
    };

    const menuView = (menu: VenueMenu) => {
      const picked = menu.items.find((item) => item.id === model.picked);

      if (picked !== undefined && picked.available) {
        return addForm(picked);
      }

      if (menu.items.length === 0) {
        return h.p
          .class("muted")
          .children(
            "The Menu is empty. Someone who manages the Menu adds items on the Menu page."
          );
      }

      return h.div.class("stack-tight").children(
        h.h4.class("order-menu-title").children("Add an Order"),
        ...menu.categories.map((category) => {
          const items = menu.items.filter(
            (item) => item.menuCategoryId === category.id
          );

          return items.length === 0
            ? null
            : h.section
                .class("stack-tight")
                .attr("aria-label", category.name)
                .children(
                  h.h5.class("order-category").children(category.name),
                  h.ul.class("order-menu").children(...items.map(itemView))
                );
        })
      );
    };

    const billView = (bill: BillOrders) =>
      h.div.class("stack orders").children(
        model.notice === null
          ? null
          : h.p.class("notice").attr("role", "status").children(model.notice),
        ordersView(bill),
        model.problem === null
          ? null
          : h.p
              .class("alert board-problem")
              .attr("role", "alert")
              .children(model.problem),
        h.props.canAdd
          ? AsyncResult.match(h.queries.menu, {
              onInitial: () =>
                h.p.class("loading").children("Loading the Menu…"),
              onFailure: () =>
                h.p
                  .class("alert")
                  .attr("role", "alert")
                  .children(
                    "Qulo couldn’t load the Menu. Check your internet connection and try again."
                  ),
              onSuccess: ({ value: menu }) => menuView(menu),
            })
          : null
      );

    const loaded = {
      onInitial: () => h.p.class("loading").children("Loading the Orders…"),
      onFailure: () =>
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            "Qulo couldn’t load the Orders. Check your internet connection and try again."
          ),
      onSuccess: ({ value }: { readonly value: BillOrders }) => billView(value),
    };

    return h.props.bill._tag === "Session"
      ? AsyncResult.match(h.queries.sessionOrders, loaded)
      : AsyncResult.match(h.queries.counterSaleOrders, loaded);
  },
});

export const OrdersPanel = OrdersPanelNoDeps.pipe(
  Component.provide(GetSessionOrders.layer),
  Component.provide(GetCounterSaleOrders.layer),
  Component.provide(AddCounterSaleOrder.layer),
  Component.provide(ListMenu.layer),
  Component.provide(AddOrder.layer),
  Component.provide(VoidOrder.layer),
  Component.provide(SetMenuItemAvailability.layer)
);
