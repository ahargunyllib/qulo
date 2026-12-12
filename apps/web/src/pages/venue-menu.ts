import type { MenuCategory, MenuItem } from "@qulo/domain";
import {
  canManageMenu,
  canSetMenuAvailability,
  MenuCategoryId,
  MenuCategoryNameInput,
  MenuItemId,
  MenuItemNameInput,
  menuLimits,
  VenueId,
} from "@qulo/domain";
import { Match, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import {
  AddMenuCategory,
  AddMenuItem,
  ArchiveMenuCategory,
  ArchiveMenuItem,
  EditMenuItem,
  ListMenu,
  RenameMenuCategory,
  ReorderMenuCategories,
  ReorderMenuItems,
  SetMenuItemAvailability,
} from "../api/menu.ts";
import { GetVenue } from "../api/venues.ts";
import { rupiahText } from "../components/rate-windows.ts";

const decodeCategoryName = Schema.decodeUnknownOption(MenuCategoryNameInput);
const decodeItemName = Schema.decodeUnknownOption(MenuItemNameInput);

/**
 * What the person is editing: a new Menu category, a Menu category's name, a
 * new Menu item in a Menu category, or a Menu item's name, Menu category and
 * price. Each field is kept as typed.
 */
const Draft = Schema.Union([
  Schema.TaggedStruct("NewCategory", { name: Schema.String }),
  Schema.TaggedStruct("RenameCategory", {
    menuCategoryId: Schema.String,
    name: Schema.String,
  }),
  Schema.TaggedStruct("NewItem", {
    menuCategoryId: Schema.String,
    name: Schema.String,
    price: Schema.String,
  }),
  Schema.TaggedStruct("EditItem", {
    menuItemId: Schema.String,
    menuCategoryId: Schema.String,
    name: Schema.String,
    price: Schema.String,
  }),
]);

type Draft = typeof Draft.Type;

/** What the person asked to archive, waiting for them to confirm. */
const Archiving = Schema.TaggedStruct("Archiving", {
  kind: Schema.Literals(["category", "item"]),
  id: Schema.String,
});

type Archiving = typeof Archiving.Type;

/** A refusal in plain words, next to what it is about. */
const Problem = Schema.Struct({ about: Schema.String, text: Schema.String });

type Problem = typeof Problem.Type;

/** Whole rupiah as typed: digits, with dots or commas between thousands. */
const priceOf = (text: string) => {
  const trimmed = text.trim();

  return /^(?:\d{1,12}|\d{1,3}(?:[.,]\d{3}){1,3})$/u.test(trimmed)
    ? Option.filter(
        Option.some(Number(trimmed.replaceAll(/[.,]/gu, ""))),
        (amount) => amount <= menuLimits.price
      )
    : Option.none();
};

/** A Menu item's draft as the API takes it, if its name and price are valid. */
const itemPayload = (item: {
  readonly menuCategoryId: string;
  readonly name: string;
  readonly price: string;
}) => {
  const name = decodeItemName(item.name);
  const price = priceOf(item.price);

  return Option.isSome(name) && Option.isSome(price)
    ? Option.some({
        name: name.value,
        menuCategoryId: MenuCategoryId.make(item.menuCategoryId),
        price: price.value,
      })
    : Option.none();
};

const failedText =
  "That didn’t save. Check your internet connection and try again.";

/** "Iced tea", "Iced tea and Coffee", or "Iced tea, Coffee and Fries". */
const namesText = (names: readonly string[]) => {
  const last = names.at(-1) ?? "";
  const rest = names.slice(0, -1);

  return rest.length === 0 ? last : `${rest.join(", ")} and ${last}`;
};

/** The plain words for a refusal, by the error's tag. */
const problemText = (failure: {
  readonly _tag: string;
  readonly items?: readonly string[];
}) =>
  Match.value(failure._tag).pipe(
    Match.withReturnType<string>(),
    Match.when(
      "MenuCategoryNameTaken",
      () => "Another Menu category already has this name. Pick another name."
    ),
    Match.when(
      "MenuItemNameTaken",
      () => "Another Menu item already has this name. Pick another name."
    ),
    Match.when(
      "MenuCategoryNotFound",
      () =>
        "This Menu category was archived or no longer exists. Reload the page."
    ),
    Match.when(
      "MenuItemNotFound",
      () => "This Menu item was archived or no longer exists. Reload the page."
    ),
    Match.when("MenuCategoryInUse", () => {
      const items = failure.items ?? [];
      const one = items.length === 1;

      return `${namesText(items)} ${one ? "is" : "are"} still in this Menu category. Move ${
        one ? "it" : "them"
      } to another Menu category or archive ${one ? "it" : "them"} first.`;
    }),
    Match.when(
      "MenuOrderStale",
      () =>
        "Someone changed the Menu while you were here. We loaded it again, so try once more."
    ),
    Match.when(
      "NotAllowed",
      () => "Your Role can’t do this anymore. Ask your Venue’s Owner."
    ),
    Match.when(
      "InvalidRequest",
      () => "Check the name and price, then save again."
    ),
    Match.orElse(() => failedText)
  );

export const VenueMenuMessage = UiSchema.TaggedEnum({
  PressedAddCategory: {},
  PressedRenameCategory: { menuCategoryId: Schema.String, name: Schema.String },
  PressedAddItem: { menuCategoryId: Schema.String },
  PressedEditItem: {
    menuItemId: Schema.String,
    menuCategoryId: Schema.String,
    name: Schema.String,
    price: Schema.String,
  },
  PressedCancel: {},
  ChangedName: { value: Schema.String },
  ChangedPrice: { value: Schema.String },
  ChangedCategory: { value: Schema.String },
  PressedSave: {},
  Saved: { text: Schema.String },
  NotSaved: { text: Schema.String },
  PressedArchive: { archiving: Archiving },
  PressedKeep: {},
  ConfirmedArchive: { archiving: Archiving, name: Schema.String },
  Archived: { text: Schema.String },
  NotArchived: { problem: Problem },
  PressedMoveCategory: {
    order: Schema.Array(Schema.String),
    menuCategoryId: Schema.String,
  },
  PressedMoveItem: {
    order: Schema.Array(Schema.String),
    menuItemId: Schema.String,
  },
  Moved: {},
  NotMoved: { problem: Problem },
  PressedAvailability: {
    menuItemId: Schema.String,
    name: Schema.String,
    available: Schema.Boolean,
  },
  Marked: { text: Schema.String },
  NotMarked: { problem: Problem },
});

const Message = VenueMenuMessage;

/** The answer to a save: a notice with the saved name, or the refusal in plain words. */
const saved = (text: (name: string) => string) =>
  Command.match({
    onSuccess: (done: { readonly name: string }) =>
      Message.Saved({ text: text(done.name) }),
    onFailure: (failure: { readonly _tag: string }) =>
      Message.NotSaved({ text: problemText(failure) }),
  });

const NAME_ID = "menu-draft-name";
const NAME_ERROR_ID = "menu-draft-name-error";
const PRICE_ID = "menu-draft-price";
const CATEGORY_ID = "menu-draft-category";

/** What a Draft is about, to place its problem next to it. */
const aboutOf = (draft: Draft) =>
  Match.value(draft).pipe(
    Match.tagsExhaustive({
      NewCategory: () => "new-category",
      RenameCategory: ({ menuCategoryId }) => menuCategoryId,
      NewItem: ({ menuCategoryId }) => `new-item-${menuCategoryId}`,
      EditItem: ({ menuItemId }) => menuItemId,
    })
  );

/** `ids` with the one at `at` swapped with its neighbour up or down, if any. */
const swapped = (
  ids: readonly string[],
  id: string,
  other: string | undefined
) =>
  other === undefined
    ? Option.none()
    : Option.some(
        ids.map((candidate) => {
          if (candidate === id) {
            return other;
          }

          return candidate === other ? id : candidate;
        })
      );

/** The Menu categories' order with one moved one place up or down. */
const movedCategory = (
  categories: readonly MenuCategory[],
  category: MenuCategory,
  direction: "up" | "down"
) => {
  const at = categories.findIndex((candidate) => candidate.id === category.id);

  return swapped(
    categories.map((candidate) => candidate.id),
    category.id,
    categories[direction === "up" ? at - 1 : at + 1]?.id
  );
};

/**
 * The Menu items' order with one moved one place up or down among the items
 * of its Menu category. Items of other Menu categories keep their places.
 */
const movedItem = (
  items: readonly MenuItem[],
  item: MenuItem,
  direction: "up" | "down"
) => {
  const inCategory = items.filter(
    (candidate) => candidate.menuCategoryId === item.menuCategoryId
  );

  const at = inCategory.findIndex((candidate) => candidate.id === item.id);

  return swapped(
    items.map((candidate) => candidate.id),
    item.id,
    inCategory[direction === "up" ? at - 1 : at + 1]?.id
  );
};

/**
 * The Venue's Menu. Any Member may open it. A Member with `manage-menu` adds,
 * renames, reorders and archives Menu categories, and adds, edits, reorders
 * and archives Menu items. A Member with `set-menu-availability` marks a
 * Menu item sold out or available again. Archived ones are hidden, and past
 * Orders keep naming them.
 */
export const VenueMenuPageNoDeps = Html.component({
  name: "VenueMenuPage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({
    draft: Schema.NullOr(Draft),
    nameInvalid: Schema.Boolean,
    priceInvalid: Schema.Boolean,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    confirming: Schema.NullOr(Archiving),
    archiving: Schema.Boolean,
    moving: Schema.Boolean,
    marking: Schema.NullOr(Schema.String),
    notice: Schema.NullOr(Schema.String),
  }),
  message: VenueMenuMessage,
  queries: {
    menu: {
      query: ListMenu,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
    // Which controls the Member's Role allows.
    venue: {
      query: GetVenue,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({
    draft: null,
    nameInvalid: false,
    priceInvalid: false,
    saving: false,
    problem: null,
    confirming: null,
    archiving: false,
    moving: false,
    marking: null,
    notice: null,
  }),
  update: {
    PressedAddCategory: ($) =>
      $.evolve({
        draft: { _tag: "NewCategory", name: "" },
        nameInvalid: false,
        priceInvalid: false,
        problem: null,
        confirming: null,
        notice: null,
      }),
    PressedRenameCategory: ($, { menuCategoryId, name }) =>
      $.evolve({
        draft: { _tag: "RenameCategory", menuCategoryId, name },
        nameInvalid: false,
        priceInvalid: false,
        problem: null,
        confirming: null,
        notice: null,
      }),
    PressedAddItem: ($, { menuCategoryId }) =>
      $.evolve({
        draft: { _tag: "NewItem", menuCategoryId, name: "", price: "" },
        nameInvalid: false,
        priceInvalid: false,
        problem: null,
        confirming: null,
        notice: null,
      }),
    PressedEditItem: ($, { menuItemId, menuCategoryId, name, price }) =>
      $.evolve({
        draft: { _tag: "EditItem", menuItemId, menuCategoryId, name, price },
        nameInvalid: false,
        priceInvalid: false,
        problem: null,
        confirming: null,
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
    ChangedPrice: ($, { value }) =>
      $.model.draft?._tag === "NewItem" || $.model.draft?._tag === "EditItem"
        ? $.evolve({
            draft: { ...$.model.draft, price: value },
            priceInvalid: false,
            problem: null,
          })
        : $.model,
    ChangedCategory: ($, { value }) =>
      $.model.draft?._tag === "EditItem"
        ? $.evolve({
            draft: { ...$.model.draft, menuCategoryId: value },
            problem: null,
          })
        : $.model,
    PressedSave: ($) => {
      const { draft } = $.model;

      if (draft === null || $.model.saving) {
        return $.model;
      }

      const venueId = VenueId.make($.props.venueId);
      const start = $.evolve({ saving: true, problem: null });

      const invalidItem = (item: {
        readonly name: string;
        readonly price: string;
      }) =>
        $.evolve({
          nameInvalid: Option.isNone(decodeItemName(item.name)),
          priceInvalid: Option.isNone(priceOf(item.price)),
        });

      return Match.value(draft).pipe(
        Match.tagsExhaustive({
          NewCategory: ({ name }) =>
            Option.match(decodeCategoryName(name), {
              onNone: () => $.evolve({ nameInvalid: true }),
              onSome: (typed) =>
                start.run(
                  AddMenuCategory.make({
                    params: { venueId },
                    payload: { name: typed },
                  }).pipe(
                    saved(
                      (done) =>
                        `Added the Menu category ${done}. Add its Menu items next.`
                    )
                  )
                ),
            }),
          RenameCategory: ({ menuCategoryId, name }) =>
            Option.match(decodeCategoryName(name), {
              onNone: () => $.evolve({ nameInvalid: true }),
              onSome: (typed) =>
                start.run(
                  RenameMenuCategory.make({
                    params: {
                      venueId,
                      menuCategoryId: MenuCategoryId.make(menuCategoryId),
                    },
                    payload: { name: typed },
                  }).pipe(saved((done) => `Saved the Menu category ${done}.`))
                ),
            }),
          NewItem: (item) =>
            Option.match(itemPayload(item), {
              onNone: () => invalidItem(item),
              onSome: (payload) =>
                start.run(
                  AddMenuItem.make({ params: { venueId }, payload }).pipe(
                    saved((done) => `Added ${done} to the Menu.`)
                  )
                ),
            }),
          EditItem: (item) =>
            Option.match(itemPayload(item), {
              onNone: () => invalidItem(item),
              onSome: (payload) =>
                start.run(
                  EditMenuItem.make({
                    params: {
                      venueId,
                      menuItemId: MenuItemId.make(item.menuItemId),
                    },
                    payload,
                  }).pipe(
                    saved(
                      (done) =>
                        `Saved ${done}. Orders already added keep the price they were added at.`
                    )
                  )
                ),
            }),
        })
      );
    },
    Saved: ($, { text }) =>
      $.evolve({ saving: false, draft: null, notice: text }),
    NotSaved: ($, { text }) =>
      $.evolve({
        saving: false,
        problem:
          $.model.draft === null
            ? null
            : { about: aboutOf($.model.draft), text },
      }),
    PressedArchive: ($, { archiving }) =>
      $.evolve({
        confirming: archiving,
        draft: null,
        problem: null,
        notice: null,
      }),
    PressedKeep: ($) => $.evolve({ confirming: null }),
    ConfirmedArchive: ($, { archiving, name }) => {
      if ($.model.archiving) {
        return $.model;
      }

      const venueId = VenueId.make($.props.venueId);

      const archived = Command.match({
        onSuccess: () =>
          Message.Archived({
            text:
              archiving.kind === "item"
                ? `Archived ${name}. It can’t be ordered, and past Orders still show it.`
                : `Archived the Menu category ${name}.`,
          }),
        onFailure: (failure: {
          readonly _tag: string;
          readonly items?: readonly string[];
        }) =>
          Message.NotArchived({
            problem: { about: archiving.id, text: problemText(failure) },
          }),
      });

      return $.evolve({ archiving: true, problem: null }).run(
        archiving.kind === "item"
          ? ArchiveMenuItem.make({
              params: { venueId, menuItemId: MenuItemId.make(archiving.id) },
            }).pipe(archived)
          : ArchiveMenuCategory.make({
              params: {
                venueId,
                menuCategoryId: MenuCategoryId.make(archiving.id),
              },
            }).pipe(archived)
      );
    },
    Archived: ($, { text }) =>
      $.evolve({ archiving: false, confirming: null, notice: text }),
    NotArchived: ($, { problem }) =>
      $.evolve({ archiving: false, confirming: null, problem }),
    PressedMoveCategory: ($, { order, menuCategoryId }) =>
      $.model.moving
        ? $.model
        : $.evolve({ moving: true, problem: null, notice: null }).run(
            ReorderMenuCategories.make({
              params: { venueId: VenueId.make($.props.venueId) },
              payload: {
                menuCategoryIds: order.map((id) => MenuCategoryId.make(id)),
              },
            }).pipe(
              Command.match({
                onSuccess: () => Message.Moved(),
                onFailure: (failure) =>
                  Message.NotMoved({
                    problem: {
                      about: menuCategoryId,
                      text: problemText(failure),
                    },
                  }),
              })
            )
          ),
    PressedMoveItem: ($, { order, menuItemId }) =>
      $.model.moving
        ? $.model
        : $.evolve({ moving: true, problem: null, notice: null }).run(
            ReorderMenuItems.make({
              params: { venueId: VenueId.make($.props.venueId) },
              payload: { menuItemIds: order.map((id) => MenuItemId.make(id)) },
            }).pipe(
              Command.match({
                onSuccess: () => Message.Moved(),
                onFailure: (failure) =>
                  Message.NotMoved({
                    problem: { about: menuItemId, text: problemText(failure) },
                  }),
              })
            )
          ),
    Moved: ($) => $.evolve({ moving: false }),
    NotMoved: ($, { problem }) => $.evolve({ moving: false, problem }),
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
                      : `${name} is sold out. It can’t be ordered until you mark it available.`,
                  }),
                onFailure: (failure) =>
                  Message.NotMarked({
                    problem: { about: menuItemId, text: problemText(failure) },
                  }),
              })
            )
          )
        : $.model,
    Marked: ($, { text }) => $.evolve({ marking: null, notice: text }),
    NotMarked: ($, { problem }) => $.evolve({ marking: null, problem }),
  },
  view: (h, model) => {
    const venueHref = `/venues/${h.props.venueId}`;

    const membership = AsyncResult.value(h.queries.venue);
    const manages = Option.exists(membership, canManageMenu);
    const marks = Option.exists(membership, canSetMenuAvailability);

    const back = h.a
      .class("back-link")
      .attr("href", venueHref)
      .children("← Your Venue");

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
        "Qulo couldn’t load your Menu. Check your internet connection and reload the page."
      );

    const problemFor = (about: string) =>
      model.problem !== null && model.problem.about === about
        ? h.p.class("alert").attr("role", "alert").children(model.problem.text)
        : null;

    const editor = (draft: Draft, categories: readonly MenuCategory[]) => {
      const isCategory =
        draft._tag === "NewCategory" || draft._tag === "RenameCategory";

      const title = Match.value(draft._tag).pipe(
        Match.withReturnType<string>(),
        Match.when("NewCategory", () => "New Menu category"),
        Match.when("RenameCategory", () => "Rename Menu category"),
        Match.when("NewItem", () => "New Menu item"),
        Match.orElse(() => "Edit Menu item")
      );

      return h.form
        .class("card stack")
        .attrs({ novalidate: "", "aria-label": title })
        .on("submit", Message.PressedSave(), { preventDefault: true })
        .children(
          h.h3.children(title),
          h.div.class("field").children(
            h.label.class("field-label").attr("for", NAME_ID).children("Name"),
            h.input
              .class("input")
              .attrs({
                id: NAME_ID,
                type: "text",
                autocomplete: "off",
                maxlength: "40",
                placeholder: isCategory ? "Drinks" : "Iced tea",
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
                    isCategory
                      ? "Give the Menu category a name of up to 40 characters, like Drinks."
                      : "Give the Menu item a name of up to 40 characters, like Iced tea."
                  )
              : null
          ),
          draft._tag === "EditItem"
            ? h.div.class("field").children(
                h.label
                  .class("field-label")
                  .attr("for", CATEGORY_ID)
                  .children("Menu category"),
                h.select
                  .class("input")
                  .attr("id", CATEGORY_ID)
                  .value(draft.menuCategoryId)
                  .on("change", ({ value }) =>
                    Message.ChangedCategory({ value })
                  )
                  .children(
                    ...categories.map((category) =>
                      h.option
                        .attr("value", category.id)
                        .children(category.name)
                    )
                  )
              )
            : null,
          draft._tag === "NewItem" || draft._tag === "EditItem"
            ? h.div.class("field").children(
                h.label
                  .class("field-label")
                  .attr("for", PRICE_ID)
                  .children("Price"),
                h.p
                  .class("field-hint")
                  .attr("id", `${PRICE_ID}-hint`)
                  .children(
                    draft._tag === "EditItem"
                      ? "In whole rupiah. Orders already added keep the price they were added at."
                      : "In whole rupiah. Enter 0 for free."
                  ),
                h.div.class("input-with-unit").children(
                  h.span
                    .class("unit")
                    .attr("aria-hidden", "true")
                    .children("Rp"),
                  h.input
                    .class("input input-short")
                    .attrs({
                      id: PRICE_ID,
                      type: "text",
                      inputmode: "numeric",
                      autocomplete: "off",
                      placeholder: "8000",
                      "aria-invalid": model.priceInvalid ? "true" : undefined,
                      "aria-describedby": model.priceInvalid
                        ? `${PRICE_ID}-hint ${PRICE_ID}-error`
                        : `${PRICE_ID}-hint`,
                    })
                    .value(draft.price)
                    .on("input", ({ value }) => Message.ChangedPrice({ value }))
                ),
                model.priceInvalid
                  ? h.p
                      .class("field-error")
                      .attrs({ id: `${PRICE_ID}-error`, role: "alert" })
                      .children(
                        `Enter a price in whole rupiah, like 8000 or 8.000, up to ${rupiahText(menuLimits.price)}.`
                      )
                  : null
              )
            : null,
          problemFor(aboutOf(draft)),
          h.div.class("venue-actions").children(
            h.button
              .class("button button-primary")
              .attr("type", "submit")
              .children(model.saving ? "Saving…" : "Save"),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedCancel())
              .children("Cancel")
          )
        );
    };

    const confirmArchive = (archiving: Archiving, name: string) =>
      h.div
        .class("stack-tight")
        .attr("role", "alert")
        .children(
          h.p.children(
            archiving.kind === "item"
              ? `Archive ${name}? It leaves the Menu and can’t be ordered. Past Orders still show it.`
              : `Archive the Menu category ${name}? It leaves the Menu.`
          ),
          h.div.class("venue-actions").children(
            h.button
              .class("button button-danger")
              .attr("type", "button")
              .on("click", Message.ConfirmedArchive({ archiving, name }))
              .children(model.archiving ? "Archiving…" : "Archive"),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedKeep())
              .children("Keep it")
          )
        );

    const isConfirming = (kind: Archiving["kind"], id: string) =>
      model.confirming !== null &&
      model.confirming.kind === kind &&
      model.confirming.id === id;

    const moveButton = (
      order: Option.Option<readonly string[]>,
      label: string,
      arrow: string,
      message: (order: readonly string[]) => typeof Message.Type
    ) =>
      h.button
        .class("button button-quiet")
        .attrs({
          type: "button",
          "aria-label": label,
          disabled: Option.isNone(order) || model.moving ? "" : undefined,
        })
        .on("click", message(Option.getOrElse(order, () => [])))
        .children(arrow);

    const itemRow = (
      item: MenuItem,
      items: readonly MenuItem[],
      categories: readonly MenuCategory[]
    ) => {
      const { draft } = model;

      if (draft?._tag === "EditItem" && draft.menuItemId === item.id) {
        return h.li.children(editor(draft, categories));
      }

      const moveItem = (direction: "up" | "down", label: string) =>
        moveButton(
          movedItem(items, item, direction),
          `${label} ${item.name}`,
          direction === "up" ? "↑" : "↓",
          (order) => Message.PressedMoveItem({ order, menuItemId: item.id })
        );

      const marking = model.marking === item.id;

      return h.li.class("stack-tight").children(
        h.div.class("table-row").children(
          h.div
            .class("stack-tight")
            .children(
              h.span.class("table-name").children(item.name),
              h.span
                .class("menu-item-terms")
                .children(
                  rupiahText(item.price),
                  item.available
                    ? null
                    : h.span.class("menu-sold-out").children("Sold out")
                )
            ),
          h.div.class("venue-actions").children(
            marks
              ? h.button
                  .class("button button-quiet")
                  .attrs({
                    type: "button",
                    "aria-pressed": item.available ? "false" : "true",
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
                  .children(
                    Match.value({ marking, available: item.available }).pipe(
                      Match.withReturnType<string>(),
                      Match.when({ marking: true }, () => "Saving…"),
                      Match.when({ available: true }, () => "Mark sold out"),
                      Match.orElse(() => "Mark available")
                    )
                  )
              : null,
            manages ? moveItem("up", "Move up") : null,
            manages ? moveItem("down", "Move down") : null,
            manages
              ? h.button
                  .class("button button-quiet")
                  .attrs({ type: "button", "aria-label": `Edit ${item.name}` })
                  .on(
                    "click",
                    Message.PressedEditItem({
                      menuItemId: item.id,
                      menuCategoryId: item.menuCategoryId,
                      name: item.name,
                      price: String(item.price),
                    })
                  )
                  .children("Edit")
              : null,
            manages && !isConfirming("item", item.id)
              ? h.button
                  .class("button button-quiet")
                  .attrs({
                    type: "button",
                    "aria-label": `Archive ${item.name}`,
                  })
                  .on(
                    "click",
                    Message.PressedArchive({
                      archiving: {
                        _tag: "Archiving",
                        kind: "item",
                        id: item.id,
                      },
                    })
                  )
                  .children("Archive")
              : null
          )
        ),
        isConfirming("item", item.id) && model.confirming !== null
          ? confirmArchive(model.confirming, item.name)
          : null,
        problemFor(item.id)
      );
    };

    /** Confirms archiving a Menu category, or names the items still in it. */
    const categoryArchiveArea = (
      category: MenuCategory,
      inCategory: readonly MenuItem[]
    ) => {
      if (model.confirming === null || !isConfirming("category", category.id)) {
        return null;
      }

      // The list may be a minute old, so the VenueObject checks again.
      if (inCategory.length === 0) {
        return confirmArchive(model.confirming, category.name);
      }

      return h.div
        .class("stack-tight")
        .attr("role", "alert")
        .children(
          h.p.class("alert").children(
            problemText({
              _tag: "MenuCategoryInUse",
              items: inCategory.map((item) => item.name),
            })
          ),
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
    };

    const categoryCard = (
      category: MenuCategory,
      categories: readonly MenuCategory[],
      items: readonly MenuItem[]
    ) => {
      const { draft } = model;

      const inCategory = items.filter(
        (item) => item.menuCategoryId === category.id
      );

      const renaming =
        draft?._tag === "RenameCategory" &&
        draft.menuCategoryId === category.id;

      const adding =
        draft?._tag === "NewItem" && draft.menuCategoryId === category.id;

      const moveCategory = (direction: "up" | "down", label: string) =>
        moveButton(
          movedCategory(categories, category, direction),
          `${label} ${category.name}`,
          direction === "up" ? "↑" : "↓",
          (order) =>
            Message.PressedMoveCategory({
              order,
              menuCategoryId: category.id,
            })
        );

      const soldOut = inCategory.filter((item) => !item.available).length;

      return h.section
        .class("card stack")
        .attr("aria-label", category.name)
        .children(
          renaming && draft !== null
            ? editor(draft, categories)
            : h.div.class("table-type-heading").children(
                h.div
                  .class("stack-tight")
                  .children(
                    h.h2.children(category.name),
                    h.span
                      .class("muted")
                      .children(
                        [
                          inCategory.length === 1
                            ? "1 Menu item"
                            : `${inCategory.length} Menu items`,
                          soldOut === 0 ? "" : `${soldOut} sold out`,
                        ]
                          .filter((part) => part !== "")
                          .join(", ")
                      )
                  ),
                manages
                  ? h.div.class("venue-actions").children(
                      moveCategory("up", "Move up"),
                      moveCategory("down", "Move down"),
                      h.button
                        .class("button button-quiet")
                        .attrs({
                          type: "button",
                          "aria-label": `Rename ${category.name}`,
                        })
                        .on(
                          "click",
                          Message.PressedRenameCategory({
                            menuCategoryId: category.id,
                            name: category.name,
                          })
                        )
                        .children("Rename"),
                      isConfirming("category", category.id)
                        ? null
                        : h.button
                            .class("button button-quiet")
                            .attrs({
                              type: "button",
                              "aria-label": `Archive ${category.name}`,
                            })
                            .on(
                              "click",
                              Message.PressedArchive({
                                archiving: {
                                  _tag: "Archiving",
                                  kind: "category",
                                  id: category.id,
                                },
                              })
                            )
                            .children("Archive")
                    )
                  : null
              ),
          categoryArchiveArea(category, inCategory),
          problemFor(category.id),
          inCategory.length === 0
            ? h.p.class("muted").children("No Menu items in it yet.")
            : h.ul
                .class("table-list")
                .children(
                  ...inCategory.map((item) => itemRow(item, items, categories))
                ),
          problemFor(`new-item-${category.id}`),
          Match.value({ manages, adding }).pipe(
            Match.when({ manages: false }, () => null),
            Match.when({ adding: true }, () =>
              draft === null ? null : editor(draft, categories)
            ),
            Match.orElse(() =>
              h.div.children(
                h.button
                  .class("button button-quiet")
                  .attr("type", "button")
                  .on(
                    "click",
                    Message.PressedAddItem({ menuCategoryId: category.id })
                  )
                  .children(`Add a Menu item to ${category.name}`)
              )
            )
          )
        );
    };

    const intro = Match.value({ manages, marks }).pipe(
      Match.withReturnType<string>(),
      Match.when(
        { manages: true },
        () =>
          "Staff add Orders from this Menu, in this order. An Order copies the price when it is added, so a new price never changes an Order. Archiving hides a Menu item or Menu category, and past Orders still show it."
      ),
      Match.when(
        { marks: true },
        () =>
          "Mark a Menu item sold out when it runs out, so nobody orders it, and available again when it is back."
      ),
      Match.orElse(
        () =>
          "Your Role can read the Menu but not change it. If something needs to change, ask your Venue’s Owner."
      )
    );

    return AsyncResult.match(h.queries.menu, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: (failure) =>
        Option.match(AsyncResult.error(failure), {
          onSome: (problem) =>
            Match.value(problem).pipe(
              Match.tagsExhaustive({
                NotAllowed: () => notFound,
                VenueNotFound: () => notFound,
                HttpApiClientError: () => cantLoad,
                InvalidRequest: () => cantLoad,
                Unauthorized: () => cantLoad,
              })
            ),
          onNone: () => cantLoad,
        }),
      onSuccess: ({ value: { categories, items } }) => {
        const { draft } = model;

        return h.section.class("stack").children(
          h.div
            .class("stack-tight")
            .children(
              back,
              h.h1.children("Menu"),
              h.p.class("muted").children(intro)
            ),
          model.notice === null
            ? null
            : h.p.class("notice").attr("role", "status").children(model.notice),
          problemFor("new-category"),
          categories.length === 0 && draft?._tag !== "NewCategory"
            ? h.div
                .class("card empty-state")
                .children(
                  h.h2.children("No Menu yet"),
                  h.p
                    .class("muted")
                    .children(
                      manages
                        ? "Start with a Menu category, such as Drinks, then add its Menu items."
                        : "Your Venue hasn’t set up its Menu yet."
                    )
                )
            : null,
          ...categories.map((category) =>
            categoryCard(category, categories, items)
          ),
          Match.value({ manages, adding: draft?._tag === "NewCategory" }).pipe(
            Match.when({ manages: false }, () => null),
            Match.when({ adding: true }, () =>
              draft === null ? null : editor(draft, categories)
            ),
            Match.orElse(() =>
              h.div.children(
                h.button
                  .class("button button-primary")
                  .attr("type", "button")
                  .on("click", Message.PressedAddCategory())
                  .children("Add a Menu category")
              )
            )
          )
        );
      },
    });
  },
});

export const VenueMenuPage = VenueMenuPageNoDeps.pipe(
  Component.provide(ListMenu.layer),
  Component.provide(GetVenue.layer),
  Component.provide(AddMenuCategory.layer),
  Component.provide(RenameMenuCategory.layer),
  Component.provide(ArchiveMenuCategory.layer),
  Component.provide(ReorderMenuCategories.layer),
  Component.provide(AddMenuItem.layer),
  Component.provide(EditMenuItem.layer),
  Component.provide(ArchiveMenuItem.layer),
  Component.provide(SetMenuItemAvailability.layer),
  Component.provide(ReorderMenuItems.layer)
);
