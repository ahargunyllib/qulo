import { DateTime, Option, Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { Permission } from "../src/index.ts";
import {
  balanceOwedAllowed,
  CollectBalanceOwedInput,
  collect,
  collectionProblemText,
  leftOf,
  Membership,
  ownerRoleId,
  ownerRoleName,
  PaymentMethodName,
  permissions,
  RoleId,
  RoleName,
  starterRoles,
  Venue,
  VenueEvent,
  VenueId,
  VenueName,
  WriteOffBalanceOwedInput,
} from "../src/index.ts";

const accepted = ["Cash", "QRIS", "E-wallet"].map((name) =>
  PaymentMethodName.make(name)
);

const collecting = (left: number, method: string, amount: number) =>
  collect({ left, method: PaymentMethodName.make(method), amount, accepted });

describe(collect, () => {
  it("takes part of what is left, and leaves the rest owed", () => {
    expect(collecting(16_000, "Cash", 6000)).toStrictEqual(
      Result.succeed({ method: "Cash", amount: 6000, left: 10_000 })
    );
  });

  it("takes all that is left, which settles it", () => {
    expect(collecting(16_000, "QRIS", 16_000)).toStrictEqual(
      Result.succeed({ method: "QRIS", amount: 16_000, left: 0 })
    );
  });

  it("copies the Venue's own spelling of the Payment method", () => {
    expect(
      Result.map(collecting(16_000, "e-WALLET", 1000), (done) => done.method)
    ).toStrictEqual(Result.succeed("E-wallet"));
  });

  it("refuses more than is left: the Member gives back the rest", () => {
    expect(collecting(16_000, "Cash", 16_001)).toStrictEqual(
      Result.fail("more-than-owed")
    );
  });

  it("refuses a Payment method the Venue doesn't accept", () => {
    expect(collecting(16_000, "Card", 1000)).toStrictEqual(
      Result.fail("method-not-accepted")
    );
  });

  it.each(["method-not-accepted", "more-than-owed"] as const)(
    "explains %s in plain words",
    (problem) => {
      expect(collectionProblemText(problem)).toMatch(/\.$/u);
    }
  );
});

describe(leftOf, () => {
  it.each([
    { name: "nothing collected", collected: [], writtenOff: 0, left: 16_000 },
    {
      name: "two collections",
      collected: [6000, 4000],
      writtenOff: 0,
      left: 6000,
    },
    {
      name: "a collection and a Write-off of the rest",
      collected: [6000],
      writtenOff: 10_000,
      left: 0,
    },
  ])("is the amount less $name", ({ collected, writtenOff, left }) => {
    expect(
      leftOf({
        amount: 16_000,
        collected: collected.map((amount) => ({ amount })),
        writtenOff:
          writtenOff === 0
            ? Option.none()
            : Option.some({ amount: writtenOff }),
      })
    ).toBe(left);
  });
});

describe("the inputs", () => {
  const decodeCollect = Schema.decodeUnknownOption(CollectBalanceOwedInput);
  const decodeWriteOff = Schema.decodeUnknownOption(WriteOffBalanceOwedInput);

  it.each([
    {
      why: "an amount of Rp0",
      body: { left: 1000, method: "Cash", amount: 0 },
    },
    {
      why: "more than Rp100,000,000",
      body: { left: 1000, method: "Cash", amount: 100_000_001 },
    },
    {
      why: "a negative amount left",
      body: { left: -1, method: "Cash", amount: 1 },
    },
    { why: "no method", body: { left: 1000, method: "", amount: 1 } },
  ])("a collection refuses $why", ({ body }) => {
    expect(decodeCollect(body)).toStrictEqual(Option.none());
  });

  it("a Write-off trims its reason", () => {
    expect(
      decodeWriteOff({ left: 1000, reason: "  Moved away " })
    ).toStrictEqual(Option.some({ left: 1000, reason: "Moved away" }));
  });

  it.each([
    { why: "a blank reason", reason: "   " },
    { why: "a reason of 201 characters", reason: "R".repeat(201) },
  ])("a Write-off refuses $why", ({ reason }) => {
    expect(decodeWriteOff({ left: 1000, reason })).toStrictEqual(Option.none());
  });
});

const roundTrip = (written: typeof VenueEvent.Encoded) =>
  Schema.encodeSync(VenueEvent)(Schema.decodeSync(VenueEvent)(written));

describe("the Balance owed Events", () => {
  const envelope = {
    venueId: "venue-1",
    actorId: "user-ana",
    correlationId: "correlation-1",
    occurredAt: "2026-12-12T03:00:00.000Z",
  };

  it.each([
    {
      type: "BalanceOwedCollected.v1",
      id: "01960000-0000-7000-8000-0000000000a0",
      ...envelope,
      payload: {
        balanceOwedId: "owed-1",
        billId: "bill-1",
        sessionId: "session-1",
        businessDay: "2026-12-12",
        paymentId: "payment-3",
        method: "QRIS",
        amount: 6000,
        left: 10_000,
      },
    },
    {
      type: "BalanceOwedCollected.v1",
      id: "01960000-0000-7000-8000-0000000000a1",
      ...envelope,
      payload: {
        balanceOwedId: "owed-2",
        billId: "bill-2",
        sessionId: null,
        businessDay: "2026-12-12",
        paymentId: "payment-4",
        method: "Cash",
        amount: 8000,
        left: 0,
      },
    },
    {
      type: "BalanceOwedWrittenOff.v1",
      id: "01960000-0000-7000-8000-0000000000a2",
      ...envelope,
      payload: {
        balanceOwedId: "owed-1",
        billId: "bill-1",
        sessionId: "session-1",
        businessDay: "2026-12-12",
        amount: 10_000,
        reason: "Moved away",
      },
    },
  ] satisfies readonly (typeof VenueEvent.Encoded)[])(
    "$type decodes as it was written",
    (written) => {
      expect(roundTrip(written)).toStrictEqual(written);
    }
  );
});

describe(balanceOwedAllowed, () => {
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

  const cashier =
    starterRoles.find((found) => found.name === "Cashier")?.permissions ?? [];

  it.each([
    {
      who: "the Owner",
      membership: new Membership({
        venue,
        role: { id: ownerRoleId, name: ownerRoleName },
        permissions,
      }),
      allowed: { collect: true, writeOff: true },
    },
    {
      who: "a Cashier",
      membership: memberWith(...cashier),
      allowed: { collect: false, writeOff: false },
    },
    {
      who: "a Member with collect-balances-owed",
      membership: memberWith("collect-balances-owed"),
      allowed: { collect: true, writeOff: false },
    },
    {
      who: "a Member with record-write-offs",
      membership: memberWith("record-write-offs"),
      allowed: { collect: false, writeOff: true },
    },
  ])("lets $who do what they may", ({ membership, allowed }) => {
    expect(balanceOwedAllowed(membership)).toStrictEqual(allowed);
  });
});
