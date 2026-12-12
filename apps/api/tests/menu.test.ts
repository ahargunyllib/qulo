import { VenueMenu } from "@qulo/api";
import {
  MenuCategory,
  MenuItem,
  Membership,
  suggestedVenueSettings,
  User,
  VenueSettings,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { seedMember } from "./support/members.ts";

/** Every Venue setting at its suggested answer, as setup sends them. */
const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeMenu = Schema.decodeUnknownSync(VenueMenu);
const decodeCategory = Schema.decodeUnknownSync(MenuCategory);
const decodeItem = Schema.decodeUnknownSync(MenuItem);

const decodeTag = Schema.decodeUnknownSync(
  Schema.Struct({ _tag: Schema.String })
);

const decodePayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);

const decodeIssues = Schema.decodeUnknownSync(
  Schema.Struct({
    _tag: Schema.String,
    issues: Schema.Array(Schema.Struct({ path: Schema.Array(Schema.String) })),
  })
);

const tagOf = async (response: Response) =>
  decodeTag(await response.json())._tag;

/** A Menu item request's body, which a test may make invalid on purpose. */
type ItemBody = Readonly<
  Partial<Record<"name" | "menuCategoryId" | "price", string | number>>
>;

/** Every Menu Event type, to check which ones a call wrote. */
const menuEvents = [
  "MenuCategorySaved.v1",
  "MenuCategoryArchived.v1",
  "MenuCategoriesReordered.v1",
  "MenuItemSaved.v1",
  "MenuItemArchived.v1",
  "MenuItemsReordered.v1",
  "MenuItemAvailabilityChanged.v1",
];

/**
 * Ana signs in and creates a Venue with the suggested setup. She is its
 * Owner. Anyone else can sign in later and be made a Member with one of the
 * Venue's Roles.
 */
const venueOfAna = async () => {
  const mail = Mailer.memory();
  const app = makeApp({ mailer: mail.layer });

  const signIn = async (email: string) => {
    await app.call("/api/auth/magic-link", { body: { email } });

    const token = Option.fromNullishOr(
      /sign-in\/link\?token=(?<token>[\w-]+)/u.exec(
        mail.sent.at(-1)?.text ?? ""
      )?.groups?.token
    ).pipe(Option.getOrThrow);

    const redeemed = await app.call("/api/auth/magic-link/redeem", {
      body: { token },
    });

    return cookieFrom(redeemed);
  };

  const ana = await signIn("ana@example.com");

  const created = await app.call("/api/venues", {
    cookie: ana,
    body: {
      name: "Rack & Roll",
      settings: suggested,
      tableTypes: [
        { name: "Regular", tables: ["1", "2", "3", "4"], hourlyRate: 30_000 },
      ],
    },
  });

  const { venue } = Schema.decodeUnknownSync(Membership)(await created.json());
  const venueObject = app.venueObject(venue.id);
  const base = `/api/venues/${venue.id}`;

  /** Signs the email in and makes them a Member with the Role. */
  const memberWith = async (email: string, roleName: string) => {
    const cookie = await signIn(email);
    const me = await app.call("/api/auth/me", { cookie });

    const { user } = Schema.decodeUnknownSync(Schema.Struct({ user: User }))(
      await me.json()
    );

    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: user.id,
      roleName,
    });

    return cookie;
  };

  /** Gives a Role exactly these Permissions, in the VenueObject and in D1. */
  const grant = (roleName: string, held: readonly string[]) => {
    for (const database of [venueObject.sqlite, app.sqlite]) {
      database
        .prepare("UPDATE roles SET permissions = ? WHERE name = ?")
        .run(JSON.stringify(held), roleName);
    }
  };

  const list = async (cookie = ana) => {
    const response = await app.call(`${base}/menu`, { cookie });

    expect(response.status).toBe(200);

    return decodeMenu(await response.json());
  };

  /**
   * The Menu as the page shows it: each active Menu category in order, with
   * its Menu items in order as `name (price)`, and `sold out` when it is.
   */
  const listed = async () => {
    const { categories, items } = await list();

    return Object.fromEntries(
      categories.map((category) => [
        category.name,
        items
          .filter((item) => item.menuCategoryId === category.id)
          .map(
            (item) =>
              `${item.name} (${item.price})${item.available ? "" : " sold out"}`
          ),
      ])
    );
  };

  const addCategory = async (name: string, cookie: string = ana) =>
    await app.call(`${base}/menu-categories`, { cookie, body: { name } });

  const renameCategory = async (
    id: string,
    name: string,
    cookie: string = ana
  ) =>
    await app.call(`${base}/menu-categories/${id}`, {
      cookie,
      body: { name },
      method: "PUT",
    });

  const archiveCategory = async (id: string, cookie: string = ana) =>
    await app.call(`${base}/menu-categories/${id}/archive`, {
      cookie,
      method: "POST",
    });

  const reorderCategories = async (ids: readonly string[], cookie = ana) =>
    await app.call(`${base}/menu-category-order`, {
      cookie,
      body: { menuCategoryIds: ids },
      method: "PUT",
    });

  const addItem = async (body: ItemBody, cookie: string = ana) =>
    await app.call(`${base}/menu-items`, { cookie, body });

  const editItem = async (id: string, body: ItemBody, cookie: string = ana) =>
    await app.call(`${base}/menu-items/${id}`, {
      cookie,
      body,
      method: "PUT",
    });

  const archiveItem = async (id: string, cookie: string = ana) =>
    await app.call(`${base}/menu-items/${id}/archive`, {
      cookie,
      method: "POST",
    });

  const setAvailable = async (
    id: string,
    available: boolean,
    cookie: string = ana
  ) =>
    await app.call(`${base}/menu-items/${id}/availability`, {
      cookie,
      body: { available },
      method: "PUT",
    });

  const reorderItems = async (ids: readonly string[], cookie = ana) =>
    await app.call(`${base}/menu-item-order`, {
      cookie,
      body: { menuItemIds: ids },
      method: "PUT",
    });

  /** Adds a Menu category that must be saved, and answers it. */
  const newCategory = async (name: string) => {
    const response = await addCategory(name);

    expect(response.status).toBe(200);

    return decodeCategory(await response.json());
  };

  /** Adds a Menu item that must be saved, and answers it. */
  const newItem = async (
    name: string,
    category: MenuCategory,
    price = 10_000
  ) => {
    const response = await addItem({
      name,
      menuCategoryId: category.id,
      price,
    });

    expect(response.status).toBe(200);

    return decodeItem(await response.json());
  };

  /** The payloads of the Events of this type, oldest first. */
  const events = (type: string) =>
    venueObject.sqlite
      .prepare("SELECT payload FROM events WHERE type = ? ORDER BY id")
      .all(type)
      .map((row) => decodePayload(String(row.payload)));

  /** How many Menu Events the Venue wrote, of every type. */
  const menuEventCount = () =>
    menuEvents.reduce((count, type) => count + events(type).length, 0);

  /** A row of `table`, by id: its name and whether it is archived. */
  const stored = (table: "menu_categories" | "menu_items", id: string) => ({
    ...venueObject.sqlite
      .prepare(
        `SELECT name, archived_at IS NOT NULL AS archived FROM ${table} WHERE id = ?`
      )
      .get(id),
  });

  return {
    app,
    venue,
    venueObject,
    ana,
    base,
    memberWith,
    grant,
    list,
    listed,
    addCategory,
    renameCategory,
    archiveCategory,
    reorderCategories,
    addItem,
    editItem,
    archiveItem,
    setAvailable,
    reorderItems,
    newCategory,
    newItem,
    events,
    menuEventCount,
    stored,
  };
};

describe("List the Menu", () => {
  it("starts with no Menu: setup doesn't ask for one", async () => {
    const { list, menuEventCount } = await venueOfAna();

    await expect(list()).resolves.toStrictEqual({ categories: [], items: [] });
    expect(menuEventCount()).toBe(0);
  });

  it("lets any Member read it, even one whose Role holds no Permission", async () => {
    const { memberWith, grant, list, newCategory, newItem } =
      await venueOfAna();

    const drinks = await newCategory("Drinks");

    await newItem("Iced tea", drinks, 8000);

    const budi = await memberWith("budi@example.com", "Cashier");

    grant("Cashier", []);

    await expect(list(budi)).resolves.toMatchObject({
      categories: [{ name: "Drinks" }],
      items: [{ name: "Iced tea", price: 8000, available: true }],
    });
  });

  it("answers a request without an auth session with 401", async () => {
    const { app, base } = await venueOfAna();

    const response = await app.call(`${base}/menu`);

    expect(response.status).toBe(401);
  });

  it("answers a Venue the User isn't a Member of with 404", async () => {
    const { base } = await venueOfAna();
    const other = await venueOfAna();

    const response = await other.app.call(`${base}/menu`, {
      cookie: other.ana,
    });

    expect(response.status).toBe(404);
  });

  it("leaves no D1 rows behind: only the VenueObject reads the Menu", async () => {
    const {
      newCategory,
      newItem,
      setAvailable,
      archiveItem,
      archiveCategory,
      venueObject,
    } = await venueOfAna();

    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks);

    await setAvailable(tea.id, false);
    await archiveItem(tea.id);
    await archiveCategory(drinks.id);

    const behind = venueObject.sqlite
      .prepare("SELECT COUNT(*) AS count FROM d1_behind")
      .get();

    expect(Number(behind?.count)).toBe(0);
  });
});

describe("Menu categories", () => {
  it("adds one with a trimmed name, last in the order, and records it", async () => {
    const { addCategory, newCategory, listed, events } = await venueOfAna();

    await newCategory("Drinks");

    const added = await addCategory("  Food ");

    expect(added.status).toBe(200);

    const food = decodeCategory(await added.json());

    expect(food.name).toBe("Food");
    await expect(listed()).resolves.toStrictEqual({ Drinks: [], Food: [] });
    expect(events("MenuCategorySaved.v1").at(-1)).toStrictEqual({
      menuCategoryId: food.id,
      name: "Food",
      previous: null,
    });
  });

  it("refuses a name another active Menu category has, without case", async () => {
    const { newCategory, addCategory, events } = await venueOfAna();

    await newCategory("Drinks");

    const added = await addCategory(" DRINKS ");

    expect(added.status).toBe(409);
    await expect(tagOf(added)).resolves.toBe("MenuCategoryNameTaken");
    expect(events("MenuCategorySaved.v1")).toHaveLength(1);
  });

  it("renames one and records the name before", async () => {
    const { newCategory, renameCategory, listed, events } = await venueOfAna();
    const drinks = await newCategory("Drinks");

    const renamed = await renameCategory(drinks.id, "Cold drinks");

    expect(renamed.status).toBe(200);
    await expect(listed()).resolves.toStrictEqual({ "Cold drinks": [] });
    expect(events("MenuCategorySaved.v1").at(-1)).toStrictEqual({
      menuCategoryId: drinks.id,
      name: "Cold drinks",
      previous: { name: "Drinks" },
    });
  });

  it("writes nothing for a rename to the same name", async () => {
    const { newCategory, renameCategory, menuEventCount } = await venueOfAna();
    const drinks = await newCategory("Drinks");

    const renamed = await renameCategory(drinks.id, " Drinks ");

    expect(renamed.status).toBe(200);
    expect(menuEventCount()).toBe(1);
  });

  it("lets a Menu category change the case of its own name", async () => {
    const { newCategory, renameCategory, listed } = await venueOfAna();
    const drinks = await newCategory("Drinks");

    const renamed = await renameCategory(drinks.id, "DRINKS");

    expect(renamed.status).toBe(200);
    await expect(listed()).resolves.toStrictEqual({ DRINKS: [] });
  });

  it("refuses a rename to another Menu category's name", async () => {
    const { newCategory, renameCategory } = await venueOfAna();

    await newCategory("Drinks");

    const food = await newCategory("Food");

    const renamed = await renameCategory(food.id, "drinks");

    expect(renamed.status).toBe(409);
    await expect(tagOf(renamed)).resolves.toBe("MenuCategoryNameTaken");
  });

  it.each([
    { why: "no name", name: "   " },
    { why: "a 41-character name", name: "x".repeat(41) },
  ])("refuses $why with 400, naming the field", async ({ name }) => {
    const { addCategory, menuEventCount } = await venueOfAna();

    const added = await addCategory(name);

    expect(added.status).toBe(400);

    const body = decodeIssues(await added.json());

    expect({
      tag: body._tag,
      fields: [...new Set(body.issues.map((issue) => issue.path[0]))],
    }).toStrictEqual({ tag: "InvalidRequest", fields: ["name"] });
    expect(menuEventCount()).toBe(0);
  });

  it("archives an empty one: it leaves the Menu, its row stays, and its name is free", async () => {
    const { newCategory, archiveCategory, addCategory, list, stored, events } =
      await venueOfAna();

    const seasonal = await newCategory("Seasonal");

    const archived = await archiveCategory(seasonal.id);

    expect(archived.status).toBe(204);
    await expect(list()).resolves.toStrictEqual({ categories: [], items: [] });
    expect(stored("menu_categories", seasonal.id)).toStrictEqual({
      name: "Seasonal",
      archived: 1,
    });
    expect(events("MenuCategoryArchived.v1")).toStrictEqual([
      { menuCategoryId: seasonal.id, name: "Seasonal" },
    ]);

    const again = await addCategory("Seasonal");

    expect(again.status).toBe(200);
  });

  it("refuses to archive one with active Menu items, and names them", async () => {
    const { newCategory, newItem, archiveCategory, listed, events } =
      await venueOfAna();

    const drinks = await newCategory("Drinks");

    await newItem("Iced tea", drinks, 8000);
    await newItem("Coffee", drinks, 12_000);

    const archived = await archiveCategory(drinks.id);

    expect(archived.status).toBe(409);
    await expect(archived.json()).resolves.toStrictEqual({
      _tag: "MenuCategoryInUse",
      items: ["Iced tea", "Coffee"],
    });
    await expect(listed()).resolves.toStrictEqual({
      Drinks: ["Iced tea (8000)", "Coffee (12000)"],
    });
    expect(events("MenuCategoryArchived.v1")).toStrictEqual([]);
  });

  it("archives one once its Menu items are archived or moved", async () => {
    const { newCategory, newItem, archiveItem, editItem, archiveCategory } =
      await venueOfAna();

    const drinks = await newCategory("Drinks");
    const food = await newCategory("Food");
    const tea = await newItem("Iced tea", drinks);
    const fries = await newItem("Fries", drinks);

    await archiveItem(tea.id);
    await editItem(fries.id, {
      name: "Fries",
      menuCategoryId: food.id,
      price: 10_000,
    });

    const archived = await archiveCategory(drinks.id);

    expect(archived.status).toBe(204);
  });

  it("can't rename or archive an archived Menu category", async () => {
    const { newCategory, archiveCategory, renameCategory, menuEventCount } =
      await venueOfAna();

    const seasonal = await newCategory("Seasonal");

    await archiveCategory(seasonal.id);

    const renamed = await renameCategory(seasonal.id, "Winter");
    const again = await archiveCategory(seasonal.id);

    expect([renamed.status, again.status]).toStrictEqual([404, 404]);
    await expect(tagOf(renamed)).resolves.toBe("MenuCategoryNotFound");
    expect(menuEventCount()).toBe(2);
  });

  it("puts them in a new order and records the order before", async () => {
    const { newCategory, reorderCategories, list, events } = await venueOfAna();

    const drinks = await newCategory("Drinks");
    const food = await newCategory("Food");
    const snacks = await newCategory("Snacks");

    const reordered = await reorderCategories([snacks.id, drinks.id, food.id]);

    expect(reordered.status).toBe(200);

    const { categories } = await list();

    expect(categories.map((category) => category.name)).toStrictEqual([
      "Snacks",
      "Drinks",
      "Food",
    ]);
    expect(events("MenuCategoriesReordered.v1")).toStrictEqual([
      {
        menuCategoryIds: [snacks.id, drinks.id, food.id],
        previous: [drinks.id, food.id, snacks.id],
      },
    ]);
  });

  it("keeps the order right after one is archived", async () => {
    const { newCategory, archiveCategory, reorderCategories, list } =
      await venueOfAna();

    const old = await newCategory("Old");
    const drinks = await newCategory("Drinks");
    const food = await newCategory("Food");
    const snacks = await newCategory("Snacks");

    await archiveCategory(old.id);

    // Food keeps the middle place, but not its old position.
    const reordered = await reorderCategories([snacks.id, food.id, drinks.id]);

    expect(reordered.status).toBe(200);

    const { categories } = await list();

    expect(categories.map((category) => category.name)).toStrictEqual([
      "Snacks",
      "Food",
      "Drinks",
    ]);
  });

  it("writes nothing for the same order", async () => {
    const { newCategory, reorderCategories, menuEventCount } =
      await venueOfAna();

    const drinks = await newCategory("Drinks");
    const food = await newCategory("Food");

    const reordered = await reorderCategories([drinks.id, food.id]);

    expect(reordered.status).toBe(200);
    expect(menuEventCount()).toBe(2);
  });

  it.each([
    { why: "one is missing", order: (a: string) => [a] },
    { why: "one is twice", order: (a: string, b: string) => [a, b, a] },
    {
      why: "one is unknown",
      order: (a: string, b: string) => [a, b, "category-none"],
    },
  ])("refuses an order where $why as stale", async ({ order }) => {
    const { newCategory, reorderCategories, events } = await venueOfAna();

    const drinks = await newCategory("Drinks");
    const food = await newCategory("Food");

    const reordered = await reorderCategories(order(food.id, drinks.id));

    expect(reordered.status).toBe(409);
    await expect(tagOf(reordered)).resolves.toBe("MenuOrderStale");
    expect(events("MenuCategoriesReordered.v1")).toStrictEqual([]);
  });
});

describe("Menu items", () => {
  it("adds one with a trimmed name, available and last in the order, and records it", async () => {
    const { newCategory, newItem, addItem, listed, events } =
      await venueOfAna();

    const drinks = await newCategory("Drinks");

    await newItem("Coffee", drinks, 12_000);

    const added = await addItem({
      name: "  Iced tea ",
      menuCategoryId: drinks.id,
      price: 8000,
    });

    expect(added.status).toBe(200);

    const tea = decodeItem(await added.json());

    expect({
      name: tea.name,
      price: tea.price,
      available: tea.available,
    }).toStrictEqual({ name: "Iced tea", price: 8000, available: true });
    await expect(listed()).resolves.toStrictEqual({
      Drinks: ["Coffee (12000)", "Iced tea (8000)"],
    });
    expect(events("MenuItemSaved.v1").at(-1)).toStrictEqual({
      menuItemId: tea.id,
      name: "Iced tea",
      menuCategoryId: drinks.id,
      price: 8000,
      previous: null,
    });
  });

  it("takes a free Menu item", async () => {
    const { newCategory, addItem } = await venueOfAna();
    const drinks = await newCategory("Drinks");

    const added = await addItem({
      name: "Water",
      menuCategoryId: drinks.id,
      price: 0,
    });

    expect(added.status).toBe(200);
  });

  it("refuses a name another active Menu item has, in any Menu category, without case", async () => {
    const { newCategory, newItem, addItem, events } = await venueOfAna();

    const drinks = await newCategory("Drinks");
    const food = await newCategory("Food");

    await newItem("Iced tea", drinks);

    const added = await addItem({
      name: " ICED TEA",
      menuCategoryId: food.id,
      price: 9000,
    });

    expect(added.status).toBe(409);
    await expect(tagOf(added)).resolves.toBe("MenuItemNameTaken");
    expect(events("MenuItemSaved.v1")).toHaveLength(1);
  });

  it("lets a Menu item share a name with a Menu category", async () => {
    const { newCategory, addItem } = await venueOfAna();
    const coffee = await newCategory("Coffee");

    const added = await addItem({
      name: "Coffee",
      menuCategoryId: coffee.id,
      price: 12_000,
    });

    expect(added.status).toBe(200);
  });

  it("refuses an archived or unknown Menu category", async () => {
    const { newCategory, archiveCategory, addItem, menuEventCount } =
      await venueOfAna();

    const seasonal = await newCategory("Seasonal");

    await archiveCategory(seasonal.id);

    const archived = await addItem({
      name: "Eggnog",
      menuCategoryId: seasonal.id,
      price: 15_000,
    });

    const unknown = await addItem({
      name: "Eggnog",
      menuCategoryId: "category-none",
      price: 15_000,
    });

    expect([archived.status, unknown.status]).toStrictEqual([404, 404]);
    await expect(tagOf(archived)).resolves.toBe("MenuCategoryNotFound");
    await expect(tagOf(unknown)).resolves.toBe("MenuCategoryNotFound");
    expect(menuEventCount()).toBe(2);
  });

  it.each([
    { field: "price", value: -1 },
    { field: "price", value: 8000.5 },
    { field: "price", value: 100_000_001 },
    { field: "price", value: "8000" },
    { field: "name", value: "   " },
    { field: "name", value: "x".repeat(41) },
  ])(
    "refuses $field $value with 400, naming the field",
    async ({ field, value }) => {
      const { newCategory, addItem, events } = await venueOfAna();
      const drinks = await newCategory("Drinks");

      const added = await addItem({
        name: "Iced tea",
        menuCategoryId: drinks.id,
        price: 8000,
        [field]: value,
      });

      expect(added.status).toBe(400);

      const body = decodeIssues(await added.json());

      expect({
        tag: body._tag,
        fields: [...new Set(body.issues.map((issue) => issue.path[0]))],
      }).toStrictEqual({ tag: "InvalidRequest", fields: [field] });
      expect(events("MenuItemSaved.v1")).toStrictEqual([]);
    }
  );

  it("edits the name and price, keeps its place, and records what they were", async () => {
    const { newCategory, newItem, editItem, listed, events } =
      await venueOfAna();

    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks, 8000);

    await newItem("Coffee", drinks, 12_000);

    const edited = await editItem(tea.id, {
      name: "Iced lemon tea",
      menuCategoryId: drinks.id,
      price: 10_000,
    });

    expect(edited.status).toBe(200);
    await expect(listed()).resolves.toStrictEqual({
      Drinks: ["Iced lemon tea (10000)", "Coffee (12000)"],
    });
    expect(events("MenuItemSaved.v1").at(-1)).toStrictEqual({
      menuItemId: tea.id,
      name: "Iced lemon tea",
      menuCategoryId: drinks.id,
      price: 10_000,
      previous: { name: "Iced tea", menuCategoryId: drinks.id, price: 8000 },
    });
  });

  it("moves one to another Menu category, last there", async () => {
    const { newCategory, newItem, editItem, listed } = await venueOfAna();

    const drinks = await newCategory("Drinks");
    const food = await newCategory("Food");
    const fries = await newItem("Fries", drinks, 15_000);

    await newItem("Noodles", food, 18_000);
    await newItem("Coffee", drinks, 12_000);

    const edited = await editItem(fries.id, {
      name: "Fries",
      menuCategoryId: food.id,
      price: 15_000,
    });

    expect(edited.status).toBe(200);
    await expect(listed()).resolves.toStrictEqual({
      Drinks: ["Coffee (12000)"],
      Food: ["Noodles (18000)", "Fries (15000)"],
    });
  });

  it("keeps a sold-out Menu item sold out when it is edited", async () => {
    const { newCategory, newItem, setAvailable, editItem } = await venueOfAna();

    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks, 8000);

    await setAvailable(tea.id, false);

    const edited = await editItem(tea.id, {
      name: "Iced tea",
      menuCategoryId: drinks.id,
      price: 9000,
    });

    await expect(edited.json()).resolves.toMatchObject({
      price: 9000,
      available: false,
    });
  });

  it("writes nothing when nothing changes", async () => {
    const { newCategory, newItem, editItem, menuEventCount } =
      await venueOfAna();

    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks, 8000);

    const edited = await editItem(tea.id, {
      name: " Iced tea ",
      menuCategoryId: drinks.id,
      price: 8000,
    });

    expect(edited.status).toBe(200);
    expect(menuEventCount()).toBe(2);
  });

  it("refuses another Menu item's name", async () => {
    const { newCategory, newItem, editItem } = await venueOfAna();

    const drinks = await newCategory("Drinks");

    await newItem("Iced tea", drinks);

    const coffee = await newItem("Coffee", drinks);

    const edited = await editItem(coffee.id, {
      name: "iced tea",
      menuCategoryId: drinks.id,
      price: 10_000,
    });

    expect(edited.status).toBe(409);
    await expect(tagOf(edited)).resolves.toBe("MenuItemNameTaken");
  });

  it("archives one: it leaves the Menu, its row stays, and its name is free", async () => {
    const { newCategory, newItem, archiveItem, addItem, stored, list, events } =
      await venueOfAna();

    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks, 8000);

    const archived = await archiveItem(tea.id);

    expect(archived.status).toBe(204);
    await expect(list()).resolves.toMatchObject({ items: [] });
    expect(stored("menu_items", tea.id)).toStrictEqual({
      name: "Iced tea",
      archived: 1,
    });
    expect(events("MenuItemArchived.v1")).toStrictEqual([
      { menuItemId: tea.id, name: "Iced tea", menuCategoryId: drinks.id },
    ]);

    const again = await addItem({
      name: "Iced tea",
      menuCategoryId: drinks.id,
      price: 9000,
    });

    expect(again.status).toBe(200);
  });

  it("can't edit, archive or mark an archived Menu item", async () => {
    const {
      newCategory,
      newItem,
      archiveItem,
      editItem,
      setAvailable,
      menuEventCount,
    } = await venueOfAna();

    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks, 8000);

    await archiveItem(tea.id);

    const edited = await editItem(tea.id, {
      name: "Iced tea",
      menuCategoryId: drinks.id,
      price: 9000,
    });

    const again = await archiveItem(tea.id);
    const marked = await setAvailable(tea.id, false);

    expect([edited.status, again.status, marked.status]).toStrictEqual([
      404, 404, 404,
    ]);
    await expect(tagOf(edited)).resolves.toBe("MenuItemNotFound");
    expect(menuEventCount()).toBe(3);
  });

  it("puts them in a new order and records the order before", async () => {
    const { newCategory, newItem, reorderItems, listed, events } =
      await venueOfAna();

    const drinks = await newCategory("Drinks");
    const food = await newCategory("Food");
    const tea = await newItem("Iced tea", drinks, 8000);
    const fries = await newItem("Fries", food, 15_000);
    const coffee = await newItem("Coffee", drinks, 12_000);

    const reordered = await reorderItems([coffee.id, fries.id, tea.id]);

    expect(reordered.status).toBe(200);
    await expect(listed()).resolves.toStrictEqual({
      Drinks: ["Coffee (12000)", "Iced tea (8000)"],
      Food: ["Fries (15000)"],
    });
    expect(events("MenuItemsReordered.v1")).toStrictEqual([
      {
        menuItemIds: [coffee.id, fries.id, tea.id],
        previous: [tea.id, fries.id, coffee.id],
      },
    ]);
  });

  it("keeps the order right after one is archived", async () => {
    const { newCategory, newItem, archiveItem, reorderItems, listed } =
      await venueOfAna();

    const drinks = await newCategory("Drinks");
    const old = await newItem("Old", drinks);
    const tea = await newItem("Iced tea", drinks);
    const coffee = await newItem("Coffee", drinks);
    const juice = await newItem("Juice", drinks);

    await archiveItem(old.id);

    // Coffee keeps the middle place, but not its old position.
    const reordered = await reorderItems([juice.id, coffee.id, tea.id]);

    expect(reordered.status).toBe(200);
    await expect(listed()).resolves.toStrictEqual({
      Drinks: ["Juice (10000)", "Coffee (10000)", "Iced tea (10000)"],
    });
  });

  it("writes nothing for the same order", async () => {
    const { newCategory, newItem, reorderItems, menuEventCount } =
      await venueOfAna();

    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks);
    const coffee = await newItem("Coffee", drinks);

    const reordered = await reorderItems([tea.id, coffee.id]);

    expect(reordered.status).toBe(200);
    expect(menuEventCount()).toBe(3);
  });

  it("refuses an order that misses a Menu item as stale", async () => {
    const { newCategory, newItem, reorderItems, events } = await venueOfAna();

    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks);

    await newItem("Coffee", drinks);

    const reordered = await reorderItems([tea.id]);

    expect(reordered.status).toBe(409);
    await expect(tagOf(reordered)).resolves.toBe("MenuOrderStale");
    expect(events("MenuItemsReordered.v1")).toStrictEqual([]);
  });
});

describe("Menu item availability", () => {
  it("marks one sold out, then available again, and records each change", async () => {
    const { newCategory, newItem, setAvailable, listed, events } =
      await venueOfAna();

    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks, 8000);

    const soldOut = await setAvailable(tea.id, false);

    await expect(soldOut.json()).resolves.toMatchObject({ available: false });
    await expect(listed()).resolves.toStrictEqual({
      Drinks: ["Iced tea (8000) sold out"],
    });

    const back = await setAvailable(tea.id, true);

    expect(back.status).toBe(200);
    await expect(listed()).resolves.toStrictEqual({
      Drinks: ["Iced tea (8000)"],
    });
    expect(events("MenuItemAvailabilityChanged.v1")).toStrictEqual([
      { menuItemId: tea.id, available: false },
      { menuItemId: tea.id, available: true },
    ]);
  });

  it.each([true, false])(
    "writes nothing when it is already available: %s",
    async (available) => {
      const { newCategory, newItem, setAvailable, events } = await venueOfAna();

      const drinks = await newCategory("Drinks");
      const tea = await newItem("Iced tea", drinks, 8000);

      if (!available) {
        await setAvailable(tea.id, false);
      }

      const marked = await setAvailable(tea.id, available);

      expect(marked.status).toBe(200);
      expect(events("MenuItemAvailabilityChanged.v1")).toHaveLength(
        available ? 0 : 1
      );
    }
  );

  it("refuses a value that isn't true or false", async () => {
    const { app, base, ana, newCategory, newItem } = await venueOfAna();

    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks);

    const response = await app.call(
      `${base}/menu-items/${tea.id}/availability`,
      { cookie: ana, body: { available: "no" }, method: "PUT" }
    );

    expect(response.status).toBe(400);
  });
});

describe("Permissions", () => {
  it.each([
    ["add a Menu category", "POST", "/menu-categories", { name: "Food" }],
    [
      "rename a Menu category",
      "PUT",
      "/menu-categories/CATEGORY",
      { name: "Cold drinks" },
    ],
    [
      "archive a Menu category",
      "POST",
      "/menu-categories/CATEGORY/archive",
      undefined,
    ],
    [
      "reorder the Menu categories",
      "PUT",
      "/menu-category-order",
      { menuCategoryIds: ["CATEGORY"] },
    ],
    [
      "add a Menu item",
      "POST",
      "/menu-items",
      { name: "Coffee", menuCategoryId: "CATEGORY", price: 12_000 },
    ],
    [
      "edit a Menu item",
      "PUT",
      "/menu-items/ITEM",
      { name: "Iced tea", menuCategoryId: "CATEGORY", price: 9000 },
    ],
    ["archive a Menu item", "POST", "/menu-items/ITEM/archive", undefined],
    [
      "reorder the Menu items",
      "PUT",
      "/menu-item-order",
      { menuItemIds: ["ITEM"] },
    ],
  ] as const)(
    "refuses a Member without manage-menu to %s with 403",
    async (_what, method, path, body) => {
      const { app, base, memberWith, newCategory, newItem, menuEventCount } =
        await venueOfAna();

      const cashier = await memberWith("budi@example.com", "Cashier");
      const drinks = await newCategory("Drinks");
      const tea = await newItem("Iced tea", drinks, 8000);

      const fill = (text: string) =>
        text.replace("CATEGORY", drinks.id).replace("ITEM", tea.id);

      const response = await app.call(
        `${base}${fill(path)}`,
        body === undefined
          ? { cookie: cashier, method }
          : {
              cookie: cashier,
              method,
              body: JSON.parse(fill(JSON.stringify(body))),
            }
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toStrictEqual({
        _tag: "NotAllowed",
        reason: "missing-permission",
        permission: "manage-menu",
      });
      expect(menuEventCount()).toBe(2);
    }
  );

  it("lets a Cashier, who holds set-menu-availability, mark a Menu item sold out", async () => {
    const { memberWith, newCategory, newItem, setAvailable } =
      await venueOfAna();

    const cashier = await memberWith("budi@example.com", "Cashier");
    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks, 8000);

    const marked = await setAvailable(tea.id, false, cashier);

    expect(marked.status).toBe(200);
  });

  it("refuses a Member with manage-menu but not set-menu-availability to mark one", async () => {
    const { memberWith, grant, newCategory, newItem, setAvailable, events } =
      await venueOfAna();

    const lead = await memberWith("budi@example.com", "Admin");

    grant("Admin", ["manage-menu"]);

    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks, 8000);

    const marked = await setAvailable(tea.id, false, lead);

    expect(marked.status).toBe(403);
    await expect(marked.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "set-menu-availability",
    });
    expect(events("MenuItemAvailabilityChanged.v1")).toStrictEqual([]);
  });

  it("lets a Member with manage-menu alone change the Menu", async () => {
    const { memberWith, grant, addCategory, listed } = await venueOfAna();
    const lead = await memberWith("budi@example.com", "Admin");

    grant("Admin", ["manage-menu"]);

    const added = await addCategory("Drinks", lead);

    expect(added.status).toBe(200);
    await expect(listed()).resolves.toStrictEqual({ Drinks: [] });
  });

  it("refuses in the VenueObject too, when D1 still says the Member may", async () => {
    const { memberWith, venueObject, addCategory, menuEventCount } =
      await venueOfAna();

    const admin = await memberWith("budi@example.com", "Admin");

    // The Role lost manage-menu in the VenueObject; D1's copy is behind.
    venueObject.sqlite
      .prepare(
        "UPDATE roles SET permissions = '[\"start-sessions\"]' WHERE name = 'Admin'"
      )
      .run();

    const added = await addCategory("Drinks", admin);

    expect(added.status).toBe(403);
    expect(menuEventCount()).toBe(0);
  });

  it("refuses availability in the VenueObject too, when D1 still says the Member may", async () => {
    const {
      memberWith,
      venueObject,
      newCategory,
      newItem,
      setAvailable,
      events,
    } = await venueOfAna();

    const cashier = await memberWith("budi@example.com", "Cashier");
    const drinks = await newCategory("Drinks");
    const tea = await newItem("Iced tea", drinks, 8000);

    venueObject.sqlite
      .prepare(
        "UPDATE roles SET permissions = '[\"start-sessions\"]' WHERE name = 'Cashier'"
      )
      .run();

    const marked = await setAvailable(tea.id, false, cashier);

    expect(marked.status).toBe(403);
    expect(events("MenuItemAvailabilityChanged.v1")).toStrictEqual([]);
  });
});
