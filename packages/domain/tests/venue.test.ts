import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  CorrelationId,
  EventId,
  Role,
  RoleId,
  RoleName,
  UserId,
  VenueCreated,
  VenueEvent,
  VenueId,
  VenueName,
  VenueNameInput,
  confirmsVenueName,
  starterRoles,
  suggestedVenueSettings,
} from "../src/index.ts";

const decodeName = Schema.decodeUnknownOption(VenueNameInput);

describe(VenueNameInput, () => {
  it("trims the name as typed", () => {
    expect(decodeName("  Rack & Roll  ")).toStrictEqual(
      Option.some("Rack & Roll")
    );
  });

  it.each(["", "   ", "x".repeat(81)])("refuses %j", (name) => {
    expect(Option.isNone(decodeName(name))).toBeTruthy();
  });
});

describe(confirmsVenueName, () => {
  const name = VenueName.make("Rack & Roll");

  it.each(["Rack & Roll", "  Rack & Roll  "])("accepts %j", (typed) => {
    expect(confirmsVenueName(typed, name)).toBeTruthy();
  });

  it.each(["rack & roll", "Rack and Roll", "Rack & Roll!", ""])(
    "refuses %j",
    (typed) => {
      expect(confirmsVenueName(typed, name)).toBeFalsy();
    }
  );
});

describe("VenueCreated.v2", () => {
  const event: VenueCreated = VenueCreated.make({
    id: EventId.make("01960000-0000-7000-8000-000000000001"),
    venueId: VenueId.make("venue-1"),
    actorId: UserId.make("user-1"),
    correlationId: CorrelationId.make("correlation-1"),
    occurredAt: DateTime.makeUnsafe("2026-12-11T13:00:00Z"),
    payload: {
      name: VenueName.make("Rack & Roll"),
      ownerId: UserId.make("user-1"),
      settings: suggestedVenueSettings,
      roles: starterRoles.map(
        (role, index) =>
          new Role({
            id: RoleId.make(`role-${index}`),
            name: RoleName.make(role.name),
            permissions: role.permissions,
          })
      ),
    },
  });

  it("carries the envelope and a versioned type", () => {
    expect(Schema.encodeSync(VenueEvent)(event)).toMatchObject({
      type: "VenueCreated.v2",
      id: "01960000-0000-7000-8000-000000000001",
      venueId: "venue-1",
      actorId: "user-1",
      correlationId: "correlation-1",
      occurredAt: "2026-12-11T13:00:00.000Z",
      payload: {
        settings: {
          timeZone: "Asia/Jakarta",
          businessDayCutoff: 360,
          paymentMethods: ["Cash", "QRIS", "E-wallet"],
          receiptName: null,
        },
      },
    });
  });

  it("decodes what it encodes", () => {
    const encoded = Schema.encodeSync(VenueEvent)(event);

    expect(
      Schema.encodeSync(VenueEvent)(Schema.decodeSync(VenueEvent)(encoded))
    ).toStrictEqual(encoded);
  });

  it("refuses an id that isn't a UUIDv7", () => {
    const encoded = Schema.encodeSync(VenueEvent)(event);

    expect(
      Option.isNone(
        Schema.decodeOption(VenueEvent)({
          ...encoded,
          id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
        })
      )
    ).toBeTruthy();
  });
});

describe("VenueCreated.v1", () => {
  const written = {
    type: "VenueCreated.v1",
    id: "01960000-0000-7000-8000-000000000001",
    venueId: "venue-1",
    actorId: "user-1",
    correlationId: "correlation-1",
    occurredAt: "2026-12-11T13:00:00.000Z",
    payload: {
      name: "Rack & Roll",
      ownerId: "user-1",
      settings: { timeZone: "Asia/Jakarta", businessDayCutoff: 360 },
      roles: [
        { id: "role-1", name: "Admin", permissions: ["manage-settings"] },
      ],
    },
  };

  it("still decodes as it was written, with only the settings of the time", () => {
    expect(
      Schema.encodeSync(VenueEvent)(
        Schema.decodeUnknownSync(VenueEvent)(written)
      )
    ).toStrictEqual(written);
  });
});

describe("VenueSettingsChanged.v1", () => {
  it("carries only the settings that changed, new and previous", () => {
    const written = {
      type: "VenueSettingsChanged.v1",
      id: "01960000-0000-7000-8000-000000000002",
      venueId: "venue-1",
      actorId: "user-1",
      correlationId: "correlation-2",
      occurredAt: "2026-12-11T14:00:00.000Z",
      payload: {
        changed: { tax: 1100, receiptFooter: "Thank you!" },
        previous: { tax: 0, receiptFooter: null },
      },
    };

    expect(
      Schema.encodeSync(VenueEvent)(
        Schema.decodeUnknownSync(VenueEvent)(written)
      )
    ).toStrictEqual(written);
  });

  it("refuses a changed value that isn't a valid answer", () => {
    expect(
      Option.isNone(
        Schema.decodeUnknownOption(VenueEvent)({
          type: "VenueSettingsChanged.v1",
          id: "01960000-0000-7000-8000-000000000002",
          venueId: "venue-1",
          actorId: "user-1",
          correlationId: "correlation-2",
          occurredAt: "2026-12-11T14:00:00.000Z",
          payload: {
            changed: { roundingStep: 0 },
            previous: { roundingStep: 15 },
          },
        })
      )
    ).toBeTruthy();
  });
});
