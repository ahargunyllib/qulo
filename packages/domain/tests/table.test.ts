import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { Permission } from "../src/index.ts";
import {
  canManageTables,
  isOrderOf,
  Membership,
  ownerRoleId,
  ownerRoleName,
  permissions,
  RoleId,
  RoleName,
  suggestedTableSetup,
  TableId,
  TableNameInput,
  tableNameTaken,
  TableSetup,
  TableTypeNameInput,
  Venue,
  VenueEvent,
  VenueId,
  VenueName,
} from "../src/index.ts";

const envelope = {
  venueId: "venue-1",
  actorId: "user-ana",
  correlationId: "correlation-1",
  occurredAt: "2026-12-12T09:00:00.000Z",
};

const roundTrip = (written: typeof VenueEvent.Encoded) =>
  Schema.encodeSync(VenueEvent)(Schema.decodeSync(VenueEvent)(written));

describe("the Table Events", () => {
  it.each([
    {
      type: "TableTypeSaved.v1",
      id: "01960000-0000-7000-8000-000000000030",
      ...envelope,
      payload: { tableTypeId: "type-vip", name: "VIP", previous: null },
    },
    {
      type: "TableTypeSaved.v1",
      id: "01960000-0000-7000-8000-000000000031",
      ...envelope,
      payload: {
        tableTypeId: "type-vip",
        name: "VIP room",
        previous: { name: "VIP" },
      },
    },
    {
      type: "TableTypeArchived.v1",
      id: "01960000-0000-7000-8000-000000000032",
      ...envelope,
      payload: { tableTypeId: "type-vip", name: "VIP room" },
    },
    {
      type: "TableSaved.v1",
      id: "01960000-0000-7000-8000-000000000033",
      ...envelope,
      payload: {
        tableId: "table-7",
        name: "7",
        tableTypeId: "type-regular",
        previous: null,
      },
    },
    {
      type: "TableSaved.v1",
      id: "01960000-0000-7000-8000-000000000034",
      ...envelope,
      payload: {
        tableId: "table-7",
        name: "VIP 1",
        tableTypeId: "type-vip",
        previous: { name: "7", tableTypeId: "type-regular" },
      },
    },
    {
      type: "TableArchived.v1",
      id: "01960000-0000-7000-8000-000000000035",
      ...envelope,
      payload: { tableId: "table-7", name: "VIP 1", tableTypeId: "type-vip" },
    },
    {
      type: "TablesReordered.v1",
      id: "01960000-0000-7000-8000-000000000036",
      ...envelope,
      payload: {
        tableIds: ["table-2", "table-1"],
        previous: ["table-1", "table-2"],
      },
    },
  ] satisfies readonly (typeof VenueEvent.Encoded)[])(
    "$type decodes as it was written",
    (written) => {
      expect(roundTrip(written)).toStrictEqual(written);
    }
  );
});

describe("Table names", () => {
  const decodeName = Schema.decodeUnknownOption(TableNameInput);

  it("trims a typed name", () => {
    expect(decodeName("  VIP 2 ")).toStrictEqual(Option.some("VIP 2"));
  });

  it.each(["", "   ", "x".repeat(21)])("refuses %j", (name) => {
    expect(Option.isNone(decodeName(name))).toBeTruthy();
  });

  it.each([
    { name: "vip 2", taken: true },
    { name: " VIP 2 ", taken: true },
    { name: "1", taken: true },
    { name: "VIP 3", taken: false },
    { name: "12", taken: false },
  ])("finds $name taken: $taken", ({ name, taken }) => {
    expect(
      tableNameTaken(name, [{ name: "1" }, { name: "VIP 2" }])
    ).toStrictEqual(taken);
  });
});

describe("Table type names", () => {
  const decodeName = Schema.decodeUnknownOption(TableTypeNameInput);

  it("trims a typed name", () => {
    expect(decodeName(" Regular  ")).toStrictEqual(Option.some("Regular"));
  });

  it.each(["", "   ", "x".repeat(41)])("refuses %j", (name) => {
    expect(Option.isNone(decodeName(name))).toBeTruthy();
  });

  it("compares without case and spaces around", () => {
    expect(tableNameTaken("  regular", [{ name: "Regular" }])).toBeTruthy();
  });
});

describe("Table setup", () => {
  const decodeSetup = Schema.decodeUnknownOption(TableSetup);

  it("suggests one Table type, Regular, with Tables 1 to 4 at Rp30,000 an hour", () => {
    expect(suggestedTableSetup).toStrictEqual([
      { name: "Regular", tables: ["1", "2", "3", "4"], hourlyRate: 30_000 },
    ]);
    expect(Option.isSome(decodeSetup(suggestedTableSetup))).toBeTruthy();
  });

  it("takes no Table types at all", () => {
    expect(decodeSetup([])).toStrictEqual(Option.some([]));
  });

  it("trims every name", () => {
    expect(
      decodeSetup([{ name: " VIP ", tables: [" 1 ", "2"], hourlyRate: 30_000 }])
    ).toStrictEqual(
      Option.some([{ name: "VIP", tables: ["1", "2"], hourlyRate: 30_000 }])
    );
  });

  it.each([
    {
      why: "two Table types with one name",
      setup: [
        { name: "Regular", tables: ["1"], hourlyRate: 30_000 },
        { name: "regular ", tables: ["2"], hourlyRate: 30_000 },
      ],
    },
    {
      why: "two Tables with one name in different Table types",
      setup: [
        { name: "Regular", tables: ["1", "2"], hourlyRate: 30_000 },
        { name: "VIP", tables: ["2"], hourlyRate: 30_000 },
      ],
    },
    {
      why: "two Tables with one name in a Table type",
      setup: [
        { name: "Regular", tables: ["VIP 1", "vip 1"], hourlyRate: 30_000 },
      ],
    },
    {
      why: "a Table without a name",
      setup: [{ name: "Regular", tables: [" "], hourlyRate: 30_000 }],
    },
    {
      why: "more than 20 Table types",
      setup: Array.from({ length: 21 }, (_, index) => ({
        name: `Type ${index}`,
        tables: [],
        hourlyRate: 30_000,
      })),
    },
    {
      why: "more than 100 Tables in all",
      setup: [
        {
          name: "Regular",
          tables: Array.from({ length: 60 }, (_, index) => String(index)),
          hourlyRate: 30_000,
        },
        {
          name: "VIP",
          tables: Array.from({ length: 41 }, (_, index) => `VIP ${index}`),
          hourlyRate: 30_000,
        },
      ],
    },
    {
      why: "more than 100 Tables in a Table type",
      setup: [
        {
          name: "Regular",
          tables: Array.from({ length: 101 }, (_, index) => String(index)),
          hourlyRate: 30_000,
        },
      ],
    },
    {
      why: "a Table type without an hourly rate",
      setup: [{ name: "Regular", tables: ["1"] }],
    },
    {
      why: "an hourly rate below zero",
      setup: [{ name: "Regular", tables: ["1"], hourlyRate: -1 }],
    },
    {
      why: "an hourly rate in part rupiah",
      setup: [{ name: "Regular", tables: ["1"], hourlyRate: 30_000.5 }],
    },
    {
      why: "an hourly rate above Rp10,000,000",
      setup: [{ name: "Regular", tables: ["1"], hourlyRate: 10_000_001 }],
    },
  ])("refuses $why", ({ setup }) => {
    expect(Option.isNone(decodeSetup(setup))).toBeTruthy();
  });
});

describe(isOrderOf, () => {
  const [one, two, three] = ["t1", "t2", "t3"].map((id) => TableId.make(id));
  const active = [one, two, three].filter((id) => id !== undefined);

  it.each([
    { why: "every active Table once", order: [three, two, one], valid: true },
    { why: "the same order", order: [one, two, three], valid: true },
    { why: "a Table left out", order: [one, two], valid: false },
    { why: "a Table twice", order: [one, two, two], valid: false },
    {
      why: "a Table that isn't active",
      order: [one, two, TableId.make("t4")],
      valid: false,
    },
  ])("finds $why valid: $valid", ({ order, valid }) => {
    expect(
      isOrderOf(
        order.filter((id) => id !== undefined),
        active
      )
    ).toStrictEqual(valid);
  });
});

describe(canManageTables, () => {
  const venue = new Venue({
    id: VenueId.make("venue-1"),
    name: VenueName.make("Rack & Roll"),
    createdAt: DateTime.makeUnsafe("2026-12-12T00:00:00Z"),
  });

  const memberWith = (...held: readonly Permission[]) =>
    new Membership({
      venue,
      role: { id: RoleId.make("role-1"), name: RoleName.make("Floor lead") },
      permissions: held,
    });

  it("lets the Owner manage Tables", () => {
    expect(
      canManageTables(
        new Membership({
          venue,
          role: { id: ownerRoleId, name: ownerRoleName },
          permissions,
        })
      )
    ).toBeTruthy();
  });

  it("lets a Member whose Role holds manage-tables manage them", () => {
    expect(canManageTables(memberWith("manage-tables"))).toBeTruthy();
  });

  it("keeps the Tables page from a Member without manage-tables", () => {
    expect(canManageTables(memberWith("start-sessions"))).toBeFalsy();
  });
});
