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
  VenueSettings,
  starterRoles,
  suggestedVenueSettings,
} from "../src/index.ts";

const decodeName = Schema.decodeUnknownOption(VenueNameInput);
const decodeSettings = Schema.decodeUnknownOption(VenueSettings);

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

describe(VenueSettings, () => {
  it("suggests Asia/Jakarta and a 06:00 Business day cutoff", () => {
    expect(
      Schema.encodeSync(VenueSettings)(suggestedVenueSettings)
    ).toStrictEqual({
      timeZone: "Asia/Jakarta",
      businessDayCutoff: 360,
    });
  });

  it("accepts any IANA time zone and any minute of the day", () => {
    expect(
      Option.isSome(
        decodeSettings({ timeZone: "Asia/Makassar", businessDayCutoff: 0 })
      )
    ).toBeTruthy();
    expect(
      Option.isSome(
        decodeSettings({ timeZone: "Asia/Jayapura", businessDayCutoff: 1439 })
      )
    ).toBeTruthy();
  });

  it.each([
    { timeZone: "Mars/Olympus", businessDayCutoff: 360 },
    { timeZone: "Asia/Jakarta", businessDayCutoff: 1440 },
    { timeZone: "Asia/Jakarta", businessDayCutoff: 6.5 },
  ])("refuses $timeZone with cutoff $businessDayCutoff", (settings) => {
    expect(Option.isNone(decodeSettings(settings))).toBeTruthy();
  });
});

describe("VenueCreated.v1", () => {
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
      type: "VenueCreated.v1",
      id: "01960000-0000-7000-8000-000000000001",
      venueId: "venue-1",
      actorId: "user-1",
      correlationId: "correlation-1",
      occurredAt: "2026-12-11T13:00:00.000Z",
      payload: {
        settings: { timeZone: "Asia/Jakarta", businessDayCutoff: 360 },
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
