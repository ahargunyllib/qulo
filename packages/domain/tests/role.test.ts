import { Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  orderedPermissions,
  RoleNameInput,
  roleNameTaken,
  VenueEvent,
} from "../src/index.ts";

const envelope = {
  venueId: "venue-1",
  actorId: "user-ana",
  correlationId: "correlation-1",
  occurredAt: "2026-12-12T09:00:00.000Z",
};

const roundTrip = (written: typeof VenueEvent.Encoded) =>
  Schema.encodeSync(VenueEvent)(Schema.decodeSync(VenueEvent)(written));

describe("the Role Events", () => {
  it.each([
    {
      type: "RoleSaved.v1",
      id: "01960000-0000-7000-8000-000000000020",
      ...envelope,
      payload: {
        roleId: "role-floor",
        name: "Floor lead",
        permissions: ["start-sessions", "move-sessions"],
        previous: null,
      },
    },
    {
      type: "RoleSaved.v1",
      id: "01960000-0000-7000-8000-000000000021",
      ...envelope,
      payload: {
        roleId: "role-floor",
        name: "Floor lead",
        permissions: ["start-sessions"],
        previous: {
          name: "Floor",
          permissions: ["start-sessions", "move-sessions"],
        },
      },
    },
    {
      type: "RoleDeleted.v1",
      id: "01960000-0000-7000-8000-000000000022",
      ...envelope,
      payload: { roleId: "role-floor", name: "Floor lead" },
    },
  ] satisfies readonly (typeof VenueEvent.Encoded)[])(
    "$type decodes as it was written",
    (written) => {
      expect(roundTrip(written)).toStrictEqual(written);
    }
  );
});

describe("Role names", () => {
  const decodeName = Schema.decodeUnknownOption(RoleNameInput);

  it("trims a typed name", () => {
    expect(decodeName("  Floor lead ")).toStrictEqual(
      Option.some("Floor lead")
    );
  });

  it.each(["", "   ", "x".repeat(41)])("refuses %j", (name) => {
    expect(Option.isNone(decodeName(name))).toBeTruthy();
  });

  it.each([
    { name: "cashier", taken: true },
    { name: " CASHIER ", taken: true },
    { name: "owner", taken: true },
    { name: "Floor lead", taken: false },
  ])("finds $name taken: $taken", ({ name, taken }) => {
    expect(roleNameTaken(name, [{ name: "Admin" }, { name: "Cashier" }])).toBe(
      taken
    );
  });
});

describe(orderedPermissions, () => {
  it("keeps each Permission once, in the order of the fixed list", () => {
    expect(
      orderedPermissions([
        "view-today-report",
        "manage-settings",
        "view-today-report",
      ])
    ).toStrictEqual(["manage-settings", "view-today-report"]);
  });
});
