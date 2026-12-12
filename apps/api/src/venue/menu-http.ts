import type { VenueMenu } from "@qulo/api";
import {
  Api,
  CurrentUser,
  MenuCategoryInUse,
  MenuCategoryNameTaken,
  MenuCategoryNotFound,
  MenuItemNameTaken,
  MenuItemNotFound,
  MenuOrderStale,
  VenueNotFound,
} from "@qulo/api";
import type {
  Action,
  MenuCategory,
  MenuCategoryId,
  MenuItem,
  MenuItemId,
  VenueId,
} from "@qulo/domain";
import {
  actorOfMembership,
  can,
  CorrelationId,
  manageMenu,
  setMenuAvailability,
  viewMenu,
} from "@qulo/domain";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as WideEvent from "../wide-event.ts";
import type { CommandRefused, VenueGone } from "./commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "./http.ts";
import * as Memberships from "./memberships.ts";
import type {
  MenuCategoryInUse as MenuCategoryStillUsed,
  MenuRejected,
} from "./menu-commands.ts";
import {
  ArchiveMenuCategory,
  ArchiveMenuItem,
  ListMenu,
  ReorderMenuCategories,
  ReorderMenuItems,
  SaveMenuCategory,
  SaveMenuItem,
  SetMenuItemAvailability,
} from "./menu-commands.ts";

type Refusal =
  | CommandRefused
  | VenueGone
  | MenuRejected
  | MenuCategoryStillUsed;

/**
 * Sends Menu Commands to a Venue's VenueObject. The Worker never writes Menu
 * categories or Menu items itself (ADR 0002).
 */
export class MenuCommands extends Context.Service<
  MenuCommands,
  {
    readonly listMenu: (request: ListMenu) => Effect.Effect<VenueMenu, Refusal>;
    readonly saveMenuCategory: (
      command: SaveMenuCategory
    ) => Effect.Effect<MenuCategory, Refusal>;
    readonly archiveMenuCategory: (
      command: ArchiveMenuCategory
    ) => Effect.Effect<MenuCategoryId, Refusal>;
    readonly reorderMenuCategories: (
      command: ReorderMenuCategories
    ) => Effect.Effect<readonly MenuCategory[], Refusal>;
    readonly saveMenuItem: (
      command: SaveMenuItem
    ) => Effect.Effect<MenuItem, Refusal>;
    readonly archiveMenuItem: (
      command: ArchiveMenuItem
    ) => Effect.Effect<MenuItemId, Refusal>;
    readonly reorderMenuItems: (
      command: ReorderMenuItems
    ) => Effect.Effect<readonly MenuItem[], Refusal>;
    readonly setMenuItemAvailability: (
      command: SetMenuItemAvailability
    ) => Effect.Effect<MenuItem, Refusal>;
  }
>()("api/venue/MenuCommands") {}

/** Why the VenueObject refused a Menu Command, as the API answers it. */
const apiErrorOf = (rejected: MenuRejected) => {
  switch (rejected.problem) {
    case "menu-category-not-found": {
      return new MenuCategoryNotFound();
    }

    case "menu-item-not-found": {
      return new MenuItemNotFound();
    }

    case "menu-category-name-taken": {
      return new MenuCategoryNameTaken();
    }

    case "menu-item-name-taken": {
      return new MenuItemNameTaken();
    }

    case "order-stale": {
      return new MenuOrderStale();
    }

    default: {
      return rejected.problem satisfies never;
    }
  }
};

/**
 * Answers a refusal with its API error, if it is one of `errors`, the ones
 * the endpoint can meet. Any other refusal there is a bug.
 */
const rejectedAs = <S extends Schema.Top>(errors: S) => {
  const isExpected = Schema.is(errors);

  return (rejected: MenuRejected) => {
    const error = apiErrorOf(rejected);

    return isExpected(error) ? Effect.fail(error) : Effect.die(rejected);
  };
};

const handlers = HttpApiBuilder.group(
  Api,
  "menu",
  Effect.fnUntraced(function* (group) {
    const commands = yield* MenuCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * The Venue, if the User is its Member in D1 and `can()` allows the
     * action there. A non-Member gets the same 404 as a Venue that doesn't
     * exist. The VenueObject checks again from its own tables.
     */
    const allowedTo = Effect.fn("api.menu.allowedTo")(function* (
      venueId: VenueId,
      action: Action
    ) {
      const { user } = yield* CurrentUser;
      const found = yield* memberships.find({ userId: user.id, venueId });

      yield* WideEvent.annotate({ venue_id: venueId });

      if (Option.isNone(found)) {
        return yield* new VenueNotFound();
      }

      const facts = yield* memberships.venueFacts(venueId);

      yield* allowedOrNotAllowed(
        can(actorOfMembership(found.value), action, facts)
      );

      return { venueId: found.value.venue.id, actorId: user.id };
    });

    /** The Venue and actor, with a new correlation id for a Command. */
    const command = Effect.fn("api.menu.command")(function* (
      venueId: VenueId,
      action: Action
    ) {
      const who = yield* allowedTo(venueId, action);
      const correlationId = CorrelationId.make(yield* random.uuidV4());

      yield* WideEvent.annotate({ correlation_id: correlationId });

      return { ...who, correlationId };
    });

    return group.handleAll({
      list: Effect.fn("api.menu.list")(function* ({ params }) {
        const who = yield* allowedTo(params.venueId, viewMenu);

        return yield* commands.listMenu(new ListMenu(who)).pipe(
          Effect.catchTags({
            CommandRefused: notAllowed,
            VenueGone: venueGone,
            // Listing refuses nothing else.
            MenuRejected: Effect.die,
            MenuCategoryInUse: Effect.die,
          })
        );
      }, Effect.scoped),
      addCategory: Effect.fn("api.menu.addCategory")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .saveMenuCategory(
            new SaveMenuCategory({
              ...(yield* command(params.venueId, manageMenu)),
              menuCategoryId: Option.none(),
              name: payload.name,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              MenuRejected: rejectedAs(MenuCategoryNameTaken),
              MenuCategoryInUse: Effect.die,
            })
          );
      }, Effect.scoped),
      renameCategory: Effect.fn("api.menu.renameCategory")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .saveMenuCategory(
            new SaveMenuCategory({
              ...(yield* command(params.venueId, manageMenu)),
              menuCategoryId: Option.some(params.menuCategoryId),
              name: payload.name,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              MenuRejected: rejectedAs(
                Schema.Union([MenuCategoryNotFound, MenuCategoryNameTaken])
              ),
              MenuCategoryInUse: Effect.die,
            })
          );
      }, Effect.scoped),
      archiveCategory: Effect.fn("api.menu.archiveCategory")(function* ({
        params,
      }) {
        yield* commands
          .archiveMenuCategory(
            new ArchiveMenuCategory({
              ...(yield* command(params.venueId, manageMenu)),
              menuCategoryId: params.menuCategoryId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              MenuRejected: rejectedAs(MenuCategoryNotFound),
              MenuCategoryInUse: (used) =>
                Effect.fail(new MenuCategoryInUse({ items: used.items })),
            })
          );
      }, Effect.scoped),
      reorderCategories: Effect.fn("api.menu.reorderCategories")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .reorderMenuCategories(
            new ReorderMenuCategories({
              ...(yield* command(params.venueId, manageMenu)),
              menuCategoryIds: payload.menuCategoryIds,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              MenuRejected: rejectedAs(MenuOrderStale),
              MenuCategoryInUse: Effect.die,
            })
          );
      }, Effect.scoped),
      addItem: Effect.fn("api.menu.addItem")(function* ({ params, payload }) {
        return yield* commands
          .saveMenuItem(
            new SaveMenuItem({
              ...(yield* command(params.venueId, manageMenu)),
              menuItemId: Option.none(),
              input: payload,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              MenuRejected: rejectedAs(
                Schema.Union([MenuCategoryNotFound, MenuItemNameTaken])
              ),
              MenuCategoryInUse: Effect.die,
            })
          );
      }, Effect.scoped),
      editItem: Effect.fn("api.menu.editItem")(function* ({ params, payload }) {
        return yield* commands
          .saveMenuItem(
            new SaveMenuItem({
              ...(yield* command(params.venueId, manageMenu)),
              menuItemId: Option.some(params.menuItemId),
              input: payload,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              MenuRejected: rejectedAs(
                Schema.Union([
                  MenuItemNotFound,
                  MenuCategoryNotFound,
                  MenuItemNameTaken,
                ])
              ),
              MenuCategoryInUse: Effect.die,
            })
          );
      }, Effect.scoped),
      archiveItem: Effect.fn("api.menu.archiveItem")(function* ({ params }) {
        yield* commands
          .archiveMenuItem(
            new ArchiveMenuItem({
              ...(yield* command(params.venueId, manageMenu)),
              menuItemId: params.menuItemId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              MenuRejected: rejectedAs(MenuItemNotFound),
              MenuCategoryInUse: Effect.die,
            })
          );
      }, Effect.scoped),
      setItemAvailability: Effect.fn("api.menu.setItemAvailability")(
        function* ({ params, payload }) {
          return yield* commands
            .setMenuItemAvailability(
              new SetMenuItemAvailability({
                ...(yield* command(params.venueId, setMenuAvailability)),
                menuItemId: params.menuItemId,
                available: payload.available,
              })
            )
            .pipe(
              Effect.catchTags({
                CommandRefused: notAllowed,
                VenueGone: venueGone,
                MenuRejected: rejectedAs(MenuItemNotFound),
                MenuCategoryInUse: Effect.die,
              })
            );
        },
        Effect.scoped
      ),
      reorderItems: Effect.fn("api.menu.reorderItems")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .reorderMenuItems(
            new ReorderMenuItems({
              ...(yield* command(params.venueId, manageMenu)),
              menuItemIds: payload.menuItemIds,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              MenuRejected: rejectedAs(MenuOrderStale),
              MenuCategoryInUse: Effect.die,
            })
          );
      }, Effect.scoped),
    });
  })
);

/** The `menu` endpoints. Needs MenuCommands, a SQL client on D1 and SecureRandom. */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
