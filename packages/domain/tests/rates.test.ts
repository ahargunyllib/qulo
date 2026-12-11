import { DateTime, Option, Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { Permission } from "../src/index.ts";
import {
  byDate,
  canManageRates,
  DateWindowsInput,
  Membership,
  ownerRoleId,
  ownerRoleName,
  permissions,
  rateRulesOf,
  RoleId,
  RoleName,
  SavedSpecialDate,
  SpecialDateId,
  SpecialDateNameInput,
  Venue,
  VenueEvent,
  VenueId,
  VenueName,
  WeeklyInput,
  weekdays,
} from "../src/index.ts";

const envelope = {
  venueId: "venue-1",
  actorId: "user-ana",
  correlationId: "correlation-1",
  occurredAt: "2026-12-12T09:00:00.000Z",
};

const roundTrip = (written: typeof VenueEvent.Encoded) =>
  Schema.encodeSync(VenueEvent)(Schema.decodeSync(VenueEvent)(written));

const wholeWeek = { days: weekdays, start: 0, end: 0, hourlyRate: 30_000 };

describe("the Rate rule Events", () => {
  it.each([
    {
      type: "RateRulesChanged.v1",
      id: "01960000-0000-7000-8000-000000000040",
      ...envelope,
      payload: {
        tableTypeId: "type-regular",
        version: 1,
        weekly: [wholeWeek],
        previous: null,
      },
    },
    {
      type: "RateRulesChanged.v1",
      id: "01960000-0000-7000-8000-000000000041",
      ...envelope,
      payload: {
        tableTypeId: "type-regular",
        version: 2,
        weekly: [
          { days: weekdays, start: 600, end: 1080, hourlyRate: 30_000 },
          { days: weekdays, start: 1080, end: 600, hourlyRate: 40_000 },
        ],
        previous: { weekly: [wholeWeek] },
      },
    },
    {
      type: "SpecialDateSaved.v1",
      id: "01960000-0000-7000-8000-000000000042",
      ...envelope,
      payload: {
        tableTypeId: "type-regular",
        version: 3,
        specialDateId: "date-1",
        date: "2026-12-25",
        name: "Christmas",
        windows: [{ start: 0, end: 0, hourlyRate: 50_000 }],
        previous: null,
      },
    },
    {
      type: "SpecialDateSaved.v1",
      id: "01960000-0000-7000-8000-000000000043",
      ...envelope,
      payload: {
        tableTypeId: "type-regular",
        version: 4,
        specialDateId: "date-1",
        date: "2026-12-26",
        name: null,
        windows: [{ start: 0, end: 0, hourlyRate: 45_000 }],
        previous: {
          date: "2026-12-25",
          name: "Christmas",
          windows: [{ start: 0, end: 0, hourlyRate: 50_000 }],
        },
      },
    },
    {
      type: "SpecialDateRemoved.v1",
      id: "01960000-0000-7000-8000-000000000044",
      ...envelope,
      payload: {
        tableTypeId: "type-regular",
        version: 5,
        specialDateId: "date-1",
        date: "2026-12-26",
        name: null,
      },
    },
  ] satisfies readonly (typeof VenueEvent.Encoded)[])(
    "$type decodes as it was written",
    (written) => {
      expect(roundTrip(written)).toStrictEqual(written);
    }
  );
});

describe("weekly Time windows as a Member saves them", () => {
  const decode = Schema.decodeUnknownResult(WeeklyInput);

  it("takes a whole-week window", () => {
    expect(Result.isSuccess(decode([wholeWeek]))).toBeTruthy();
  });

  it.each([
    { why: "no windows", weekly: [] },
    { why: "a window with no days", weekly: [{ ...wholeWeek, days: [] }] },
    {
      why: "a day named twice in a window",
      weekly: [{ ...wholeWeek, days: ["monday", "monday"] }],
    },
    {
      why: "a rate above Rp10,000,000 an hour",
      weekly: [{ ...wholeWeek, hourlyRate: 10_000_001 }],
    },
    {
      why: "more than 50 windows",
      weekly: Array.from({ length: 51 }, () => wholeWeek),
    },
  ])("refuses $why", ({ weekly }) => {
    expect(Result.isFailure(decode(weekly))).toBeTruthy();
  });
});

describe("a Special date's Time windows as a Member saves them", () => {
  const decode = Schema.decodeUnknownResult(DateWindowsInput);

  it.each([
    { why: "no windows", windows: [], valid: false },
    {
      why: "more than 24 windows",
      windows: Array.from({ length: 25 }, () => ({
        start: 0,
        end: 0,
        hourlyRate: 1,
      })),
      valid: false,
    },
    {
      why: "one window for the whole date",
      windows: [{ start: 0, end: 0, hourlyRate: 50_000 }],
      valid: true,
    },
  ])("finds $why valid: $valid", ({ windows, valid }) => {
    expect(Result.isSuccess(decode(windows))).toStrictEqual(valid);
  });
});

describe("Special date names", () => {
  const decode = Schema.decodeUnknownOption(SpecialDateNameInput);

  it("trims a typed name", () => {
    expect(decode("  Christmas ")).toStrictEqual(Option.some("Christmas"));
  });

  it.each(["", "  ", "x".repeat(41)])("refuses %j", (name) => {
    expect(Option.isNone(decode(name))).toBeTruthy();
  });
});

const specialDate = (id: string, date: string) =>
  new SavedSpecialDate({
    id: SpecialDateId.make(id),
    date,
    name: Option.none(),
    windows: [{ start: 0, end: 0, hourlyRate: 50_000 }],
  });

describe(byDate, () => {
  it("lists Special dates by date, then by id", () => {
    expect(
      byDate([
        specialDate("b", "2027-01-01"),
        specialDate("c", "2026-12-25"),
        specialDate("a", "2026-12-25"),
      ]).map((special) => special.id)
    ).toStrictEqual(["a", "c", "b"]);
  });
});

describe(rateRulesOf, () => {
  it("gives pricing the weekly windows and each Special date's windows", () => {
    expect(
      rateRulesOf({
        weekly: [wholeWeek],
        specialDates: [specialDate("a", "2026-12-25")],
      })
    ).toStrictEqual({
      weekly: [wholeWeek],
      specialDates: [
        {
          date: "2026-12-25",
          windows: [{ start: 0, end: 0, hourlyRate: 50_000 }],
        },
      ],
    });
  });
});

describe(canManageRates, () => {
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

  it("lets the Owner manage rates", () => {
    expect(
      canManageRates(
        new Membership({
          venue,
          role: { id: ownerRoleId, name: ownerRoleName },
          permissions,
        })
      )
    ).toBeTruthy();
  });

  it("lets a Member whose Role holds manage-rates manage them", () => {
    expect(canManageRates(memberWith("manage-rates"))).toBeTruthy();
  });

  it("keeps the Rates page from a Member without manage-rates", () => {
    expect(canManageRates(memberWith("manage-tables"))).toBeFalsy();
  });
});
