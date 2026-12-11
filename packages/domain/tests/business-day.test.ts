import { DateTime } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  BusinessDayCutoff,
  businessDayOf,
  defaultBusinessDayCutoff,
} from "../src/index.ts";

const jakarta = DateTime.zoneMakeNamedUnsafe("Asia/Jakarta");

describe(businessDayOf, () => {
  // Asia/Jakarta is UTC+7 all year.
  it.each([
    ["Friday 20:00 is Friday", "2026-12-11T13:00:00Z", "2026-12-11"],
    ["Saturday 02:00 is still Friday", "2026-12-11T19:00:00Z", "2026-12-11"],
    ["Saturday 05:59 is still Friday", "2026-12-11T22:59:00Z", "2026-12-11"],
    ["Saturday 06:00 starts Saturday", "2026-12-11T23:00:00Z", "2026-12-12"],
    ["New Year 01:00 is New Year's Eve", "2026-12-31T18:00:00Z", "2026-12-31"],
    ["1 March 03:00 is 28 February", "2027-02-28T20:00:00Z", "2027-02-28"],
  ])("%s", (_, instant, expected) => {
    expect(
      businessDayOf(DateTime.makeUnsafe(instant), {
        timeZone: jakarta,
        cutoff: defaultBusinessDayCutoff,
      })
    ).toBe(expected);
  });

  it("uses the calendar day when the cutoff is midnight", () => {
    expect(
      businessDayOf(DateTime.makeUnsafe("2026-12-11T17:30:00Z"), {
        timeZone: jakarta,
        cutoff: BusinessDayCutoff.make(0),
      })
    ).toBe("2026-12-12");
  });
});
