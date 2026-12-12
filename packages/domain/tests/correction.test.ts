import { DateTime, Option, Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { Permission, Correction } from "../src/index.ts";
import {
  BusinessDay,
  BusinessDayCutoff,
  BusinessDayInput,
  CorrectBillInput,
  CorrectionInput,
  correct,
  correctedMoneyOf,
  correctionAllowed,
  correctionBusinessDay,
  correctionProblemText,
  Membership,
  ownerRoleId,
  ownerRoleName,
  PaymentId,
  PaymentMethodName,
  paymentsInForce,
  permissions,
  RoleId,
  RoleName,
  starterRoles,
  Venue,
  VenueEvent,
  VenueId,
  VenueName,
} from "../src/index.ts";

const accepted = ["Cash", "QRIS", "E-wallet"].map((name) =>
  PaymentMethodName.make(name)
);

const cash = PaymentMethodName.make("Cash");
const qris = PaymentMethodName.make("QRIS");

/** A Bill of Rp46,000 paid with Rp50,000 in cash: Rp4,000 change. */
const paidInCash = {
  paymentId: PaymentId.make("payment-1"),
  method: cash,
  amount: 50_000,
};

const money = { total: 46_000, takenIn: 46_000 };

const correcting = (
  correction: typeof CorrectionInput.Encoded,
  standing: { readonly total: number; readonly takenIn: number } = money
) =>
  correct({
    correction: Schema.decodeUnknownSync(CorrectionInput)(correction),
    money: standing,
    payments: [paidInCash],
    accepted,
    paymentId: PaymentId.make("payment-new"),
  });

describe(correct, () => {
  it("refunds up to what the Bill took in", () => {
    expect(
      correcting({ kind: "refund", method: "cash", amount: 46_000 })
    ).toStrictEqual(
      Result.succeed({ kind: "refund", method: "Cash", amount: 46_000 })
    );
  });

  it("refuses a refund that pays out more than the Bill took in", () => {
    expect(
      correcting({ kind: "refund", method: "Cash", amount: 46_001 })
    ).toStrictEqual(Result.fail("refund-too-large"));
  });

  it("refuses any refund of a Bill that took nothing in", () => {
    expect(
      correcting(
        { kind: "refund", method: "Cash", amount: 1 },
        { total: 8000, takenIn: 0 }
      )
    ).toStrictEqual(Result.fail("refund-too-large"));
  });

  it("records an extra Payment with a new Payment id", () => {
    expect(
      correcting({ kind: "extra-payment", method: "qris", amount: 5000 })
    ).toStrictEqual(
      Result.succeed({
        kind: "extra-payment",
        paymentId: "payment-new",
        method: "QRIS",
        amount: 5000,
      })
    );
  });

  it("moves a whole Payment to another Payment method", () => {
    expect(
      correcting({
        kind: "payment-method",
        paymentId: "payment-1",
        method: "QRIS",
      })
    ).toStrictEqual(
      Result.succeed({
        kind: "payment-method",
        paymentId: "payment-1",
        previous: "Cash",
        method: "QRIS",
        amount: 50_000,
      })
    );
  });

  it("refuses to move a Payment to the method it has", () => {
    expect(
      correcting({
        kind: "payment-method",
        paymentId: "payment-1",
        method: "CASH",
      })
    ).toStrictEqual(Result.fail("same-method"));
  });

  it("refuses to move a Payment the Bill doesn't have", () => {
    expect(
      correcting({
        kind: "payment-method",
        paymentId: "payment-9",
        method: "QRIS",
      })
    ).toStrictEqual(Result.fail("payment-not-found"));
  });

  it.each([
    { kind: "refund", method: "Card", amount: 1000 },
    { kind: "extra-payment", method: "Card", amount: 1000 },
    { kind: "payment-method", paymentId: "payment-1", method: "Card" },
  ] as const)(
    "refuses a $kind with a Payment method the Venue doesn't accept",
    (correction) => {
      expect(correcting(correction)).toStrictEqual(
        Result.fail("method-not-accepted")
      );
    }
  );

  it("fixes the price down to Rp0, and no lower", () => {
    expect(correcting({ kind: "price-fix", amount: -46_000 })).toStrictEqual(
      Result.succeed({ kind: "price-fix", amount: -46_000 })
    );
    expect(correcting({ kind: "price-fix", amount: -46_001 })).toStrictEqual(
      Result.fail("below-zero")
    );
  });

  it("fixes the price up", () => {
    expect(correcting({ kind: "price-fix", amount: 8000 })).toStrictEqual(
      Result.succeed({ kind: "price-fix", amount: 8000 })
    );
  });

  it.each([
    "method-not-accepted",
    "refund-too-large",
    "payment-not-found",
    "same-method",
    "below-zero",
  ] as const)("explains %s in plain words", (problem) => {
    expect(correctionProblemText(problem)).toMatch(/\.$/u);
  });
});

describe(correctedMoneyOf, () => {
  const made: readonly Correction[] = [
    { kind: "price-fix", amount: -6000 },
    { kind: "refund", method: cash, amount: 6000 },
    {
      kind: "extra-payment",
      paymentId: PaymentId.make("payment-2"),
      method: qris,
      amount: 2000,
    },
    {
      kind: "payment-method",
      paymentId: PaymentId.make("payment-1"),
      previous: cash,
      method: qris,
      amount: 30_000,
    },
  ];

  it("counts Payments less change, collections, extra Payments and refunds", () => {
    expect(
      correctedMoneyOf({
        total: 46_000,
        payments: [{ amount: 30_000 }],
        change: 0,
        collected: [{ amount: 10_000 }, { amount: 6000 }],
        corrections: made,
      })
    ).toStrictEqual({ total: 40_000, takenIn: 42_000 });
  });

  it("is what the Bill closed with before any Correction", () => {
    expect(
      correctedMoneyOf({
        total: 46_000,
        payments: [{ amount: 50_000 }],
        change: 4000,
        collected: [],
        corrections: [],
      })
    ).toStrictEqual({ total: 46_000, takenIn: 46_000 });
  });

  it("counts a Tip as taken in: it is in the Payments, not the change", () => {
    expect(
      correctedMoneyOf({
        total: 46_000,
        payments: [{ amount: 50_000 }],
        change: 0,
        collected: [],
        corrections: [],
      }).takenIn
    ).toBe(50_000);
  });
});

describe(paymentsInForce, () => {
  it("adds extra Payments and applies the newest change of each method", () => {
    const extra = PaymentId.make("payment-2");

    expect(
      paymentsInForce(
        [paidInCash],
        [
          {
            kind: "extra-payment",
            paymentId: extra,
            method: cash,
            amount: 1000,
          },
          {
            kind: "payment-method",
            paymentId: paidInCash.paymentId,
            previous: cash,
            method: qris,
            amount: 50_000,
          },
          {
            kind: "payment-method",
            paymentId: paidInCash.paymentId,
            previous: qris,
            method: PaymentMethodName.make("E-wallet"),
            amount: 50_000,
          },
          {
            kind: "payment-method",
            paymentId: extra,
            previous: cash,
            method: qris,
            amount: 1000,
          },
        ]
      )
    ).toStrictEqual([
      { ...paidInCash, method: "E-wallet" },
      { paymentId: extra, method: "QRIS", amount: 1000 },
    ]);
  });
});

describe(correctionBusinessDay, () => {
  const options = {
    // 02:00 on Sunday 13 December 2026 in Jakarta: Saturday's Business day.
    now: DateTime.makeUnsafe("2026-12-12T19:00:00Z"),
    timeZone: DateTime.zoneMakeNamedUnsafe("Asia/Jakarta"),
    cutoff: BusinessDayCutoff.make(360),
    billBusinessDay: BusinessDay.make("2026-12-10"),
  };

  it("counts toward the Business day of the Correction", () => {
    expect(
      correctionBusinessDay({ ...options, countToward: "correction-day" })
    ).toBe("2026-12-12");
  });

  it("counts toward the Business day of the Bill", () => {
    expect(correctionBusinessDay({ ...options, countToward: "bill-day" })).toBe(
      "2026-12-10"
    );
  });
});

/** A request body as a tablet may send it, right or wrong. */
type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json };

const body = (correction: Json, reason = "Coffee was cold") => ({
  corrections: 0,
  correction,
  reason,
});

describe("the inputs", () => {
  const decode = Schema.decodeUnknownOption(CorrectBillInput);

  it("trims the reason", () => {
    expect(
      Option.map(
        decode(body({ kind: "price-fix", amount: -1000 }, "  Cold  ")),
        (input) => input.reason
      )
    ).toStrictEqual(Option.some("Cold"));
  });

  it.each([
    {
      why: "a blank reason",
      value: body({ kind: "price-fix", amount: 1 }, " "),
    },
    {
      why: "a reason of 201 characters",
      value: body({ kind: "price-fix", amount: 1 }, "R".repeat(201)),
    },
    {
      why: "a price fix of Rp0",
      value: body({ kind: "price-fix", amount: 0 }),
    },
    {
      why: "a price fix of more than Rp100,000,000 off",
      value: body({ kind: "price-fix", amount: -100_000_001 }),
    },
    {
      why: "a refund of Rp0",
      value: body({ kind: "refund", method: "Cash", amount: 0 }),
    },
    {
      why: "an extra Payment of more than Rp100,000,000",
      value: body({
        kind: "extra-payment",
        method: "Cash",
        amount: 100_000_001,
      }),
    },
    {
      why: "a negative count of Corrections",
      value: { ...body({ kind: "price-fix", amount: 1 }), corrections: -1 },
    },
    { why: "an unknown kind", value: body({ kind: "void", amount: 1 }) },
  ])("refuses $why", ({ value }) => {
    expect(decode(value)).toStrictEqual(Option.none());
  });

  it.each(["2026-12-12", "2026-02-28"])("takes the Business day %s", (day) => {
    expect(Schema.decodeUnknownOption(BusinessDayInput)(day)).toStrictEqual(
      Option.some(day)
    );
  });

  it.each(["12-12-2026", "2026-13-01", "today", ""])(
    "refuses the Business day %s",
    (day) => {
      expect(Schema.decodeUnknownOption(BusinessDayInput)(day)).toStrictEqual(
        Option.none()
      );
    }
  );
});

const roundTrip = (written: typeof VenueEvent.Encoded) =>
  Schema.encodeSync(VenueEvent)(Schema.decodeSync(VenueEvent)(written));

const event = (
  id: string,
  correction: typeof Correction.Encoded,
  sessionId: string | null
): typeof VenueEvent.Encoded => ({
  type: "BillCorrected.v1",
  id,
  venueId: "venue-1",
  actorId: "user-ana",
  correlationId: "correlation-1",
  occurredAt: "2026-12-12T03:00:00.000Z",
  payload: {
    correctionId: "correction-1",
    billId: "bill-1",
    sessionId,
    businessDay: "2026-12-12",
    billBusinessDay: "2026-12-11",
    correction,
    reason: "Coffee was cold",
    total: 40_000,
  },
});

describe("BillCorrected.v1", () => {
  it.each([
    event(
      "01960000-0000-7000-8000-0000000000b0",
      { kind: "refund", method: "Cash", amount: 6000 },
      "session-1"
    ),
    event(
      "01960000-0000-7000-8000-0000000000b1",
      {
        kind: "extra-payment",
        paymentId: "payment-2",
        method: "QRIS",
        amount: 2000,
      },
      null
    ),
    event(
      "01960000-0000-7000-8000-0000000000b2",
      {
        kind: "payment-method",
        paymentId: "payment-1",
        previous: "Cash",
        method: "QRIS",
        amount: 30_000,
      },
      "session-1"
    ),
    event(
      "01960000-0000-7000-8000-0000000000b3",
      { kind: "price-fix", amount: -6000 },
      null
    ),
  ])("decodes a $payload.correction.kind as it was written", (written) => {
    expect(roundTrip(written)).toStrictEqual(written);
  });
});

describe(correctionAllowed, () => {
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
      allowed: true,
    },
    { who: "a Cashier", membership: memberWith(...cashier), allowed: false },
    {
      who: "a Member with correct-bills",
      membership: memberWith("correct-bills"),
      allowed: true,
    },
  ])("lets $who correct Bills: $allowed", ({ membership, allowed }) => {
    expect(correctionAllowed(membership)).toBe(allowed);
  });
});
