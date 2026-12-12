import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  BalanceOwedCollected,
  BalanceOwedWrittenOff,
  BillCorrected,
  BillLineView,
  BillPaid,
  Receipt,
  receiptEntryOfCollection,
  receiptEntryOfCorrection,
  receiptEntryOfWriteOff,
  receiptLinesOf,
  ReceiptSnapshot,
  receiptSnapshotOf,
  receiptStandingOf,
  ReceiptToken,
  receiptVenueOf,
  suggestedVenueSettings,
  VenueEvent,
  VenueName,
} from "../src/index.ts";

const rackAndRoll = VenueName.make("Rack & Roll");

const envelope = {
  venueId: "venue-1",
  actorId: "user-ana",
  correlationId: "correlation-1",
  occurredAt: "2026-12-11T14:00:00.000Z",
};

describe(receiptVenueOf, () => {
  it("prints the Venue's own name and nothing else without Receipt details", () => {
    expect(receiptVenueOf(rackAndRoll, suggestedVenueSettings)).toStrictEqual({
      name: "Rack & Roll",
      address: Option.none(),
      taxId: Option.none(),
      footer: Option.none(),
    });
  });

  it("prints each Receipt detail the Venue set, its Receipt name first", () => {
    expect(
      receiptVenueOf(rackAndRoll, {
        receiptName: Option.some("Rack & Roll Billiards"),
        receiptAddress: Option.some("Jl. Kaliurang 12, Yogyakarta"),
        receiptTaxId: Option.some("01.234.567.8-901.000"),
        receiptFooter: Option.some("Thank you, see you again!"),
      })
    ).toStrictEqual({
      name: "Rack & Roll Billiards",
      address: Option.some("Jl. Kaliurang 12, Yogyakarta"),
      taxId: Option.some("01.234.567.8-901.000"),
      footer: Option.some("Thank you, see you again!"),
    });
  });

  it("prints only the details set, each alone", () => {
    expect(
      receiptVenueOf(rackAndRoll, {
        ...suggestedVenueSettings,
        receiptFooter: Option.some("No outside drinks"),
      })
    ).toStrictEqual({
      name: "Rack & Roll",
      address: Option.none(),
      taxId: Option.none(),
      footer: Option.some("No outside drinks"),
    });
  });
});

const decodeLines = Schema.decodeUnknownSync(Schema.Array(BillLineView));

describe(receiptLinesOf, () => {
  it("keeps each paid Line's label and amount, without ids or Overrides", () => {
    const lines = decodeLines([
      {
        kind: "table-time",
        label: "Table time",
        tableName: "VIP 1",
        amount: 45_000,
        minutes: 85,
        billedMinutes: 90,
        pieces: [
          {
            startedAt: "2026-12-11T12:00:00.000Z",
            endedAt: "2026-12-11T13:00:00.000Z",
            minutes: 60,
            billedMinutes: 60,
            hourlyRate: 30_000,
            amount: 30_000,
          },
          {
            startedAt: "2026-12-11T13:00:00.000Z",
            endedAt: "2026-12-11T13:25:00.000Z",
            minutes: 25,
            billedMinutes: 30,
            hourlyRate: 30_000,
            amount: 15_000,
          },
        ],
        segmentId: "segment-1",
        recordedAmount: 50_000,
      },
      {
        kind: "package",
        label: "Package",
        tableName: null,
        amount: 60_000,
        minutes: 120,
        billedMinutes: 120,
        pieces: [],
        segmentId: null,
        recordedAmount: null,
      },
      {
        kind: "minimum-charge",
        label: "Minimum charge",
        tableName: null,
        amount: 5000,
        minutes: 0,
        billedMinutes: 0,
        pieces: [],
        segmentId: null,
        recordedAmount: null,
      },
      {
        kind: "order",
        orderId: "order-1",
        label: "Iced tea",
        amount: 16_000,
        quantity: 2,
        unitPrice: 8000,
        recorded: { unitPrice: 9000, quantity: 2 },
      },
      {
        kind: "discount",
        label: "Discount 10%",
        amount: -12_600,
        onTableTime: 11_000,
        onOrders: 1600,
      },
      {
        kind: "service-charge",
        label: "Service charge 5%",
        amount: 5670,
        base: 113_400,
        rate: 500,
      },
      {
        kind: "tax",
        label: "Tax 11% (included)",
        amount: 12_000,
        base: 119_070,
        rate: 1100,
        included: true,
      },
      { kind: "total-rounding", label: "Rounding", amount: -70 },
    ]);

    expect(receiptLinesOf(lines)).toStrictEqual([
      {
        kind: "table-time",
        label: "Table time",
        tableName: Option.some("VIP 1"),
        startedAt: Option.some(DateTime.makeUnsafe("2026-12-11T12:00:00Z")),
        endedAt: Option.some(DateTime.makeUnsafe("2026-12-11T13:25:00Z")),
        minutes: 85,
        billedMinutes: 90,
        amount: 45_000,
      },
      { kind: "package", label: "Package", minutes: 120, amount: 60_000 },
      { kind: "minimum-charge", label: "Minimum charge", amount: 5000 },
      {
        kind: "order",
        label: "Iced tea",
        quantity: 2,
        unitPrice: 8000,
        amount: 16_000,
      },
      { kind: "discount", label: "Discount 10%", amount: -12_600 },
      { kind: "service-charge", label: "Service charge 5%", amount: 5670 },
      {
        kind: "tax",
        label: "Tax 11% (included)",
        included: true,
        amount: 12_000,
      },
      { kind: "total-rounding", label: "Rounding", amount: -70 },
    ]);
  });

  it("leaves a table time Line's times empty when it has no priced pieces", () => {
    const [line] = receiptLinesOf(
      decodeLines([
        {
          kind: "table-time",
          label: "Table time",
          tableName: null,
          amount: 0,
          minutes: 0,
          billedMinutes: 0,
          pieces: [],
          segmentId: null,
          recordedAmount: null,
        },
      ])
    );

    expect(line).toMatchObject({
      startedAt: Option.none(),
      endedAt: Option.none(),
    });
  });
});

const token = "AAAAAAAAAAAAAAAAAAAAAA";

/** A Counter sale of two Iced teas, Rp16,000, paid Rp10,000 short of it. */
const paidJson = {
  type: "BillPaid.v2",
  id: "01960000-0000-7000-8000-000000000101",
  ...envelope,
  payload: {
    billId: "bill-1",
    sessionId: null,
    businessDay: "2026-12-11",
    sales: { tableTime: 0, foodAndDrinks: 16_000 },
    discount: 0,
    serviceCharge: 0,
    tax: 0,
    taxIncluded: false,
    rounding: 0,
    total: 16_000,
    orders: [
      {
        orderId: "order-1",
        menuItemId: "item-1",
        name: "Iced tea",
        unitPrice: 8000,
        quantity: 2,
      },
    ],
    payments: [{ paymentId: "payment-1", method: "Cash", amount: 6000 }],
    change: 0,
    tip: 0,
    balanceOwed: {
      balanceOwedId: "owed-1",
      customerName: "Budi",
      note: "Pays Friday",
      amount: 10_000,
    },
    writeOff: null,
    receipt: {
      token,
      venue: {
        name: "Rack & Roll",
        address: "Jl. Kaliurang 12",
        taxId: null,
        footer: null,
      },
      timeZone: "Asia/Jakarta",
      lines: [
        {
          kind: "order",
          label: "Iced tea",
          quantity: 2,
          unitPrice: 8000,
          amount: 16_000,
        },
      ],
    },
  },
} as const;

const decodeEvent = Schema.decodeUnknownSync(VenueEvent);

const paid = Schema.decodeUnknownSync(BillPaid)(paidJson);

describe("the BillPaid.v2 Event", () => {
  it("stores and sends the Receipt, and reads back as it was written", () => {
    expect(Schema.encodeSync(VenueEvent)(decodeEvent(paidJson))).toStrictEqual(
      paidJson
    );
  });

  it("refuses a token shorter than 128 bits", () => {
    expect(() =>
      decodeEvent({
        ...paidJson,
        payload: {
          ...paidJson.payload,
          receipt: {
            ...paidJson.payload.receipt,
            token: "AAAAAAAAAAAAAAAAAAAAA",
          },
        },
      })
    ).toThrow(/Expected a string matching/u);
  });
});

describe(ReceiptToken, () => {
  it.each([
    ["22 base64url characters", "v1nCA6TdWEFo0616mBS3Rw", true],
    ["with - and _", "-_-_-_-_-_-_-_-_-_-_-_", true],
    ["too short", "v1nCA6TdWEFo0616mBS3R", false],
    ["too long", "v1nCA6TdWEFo0616mBS3Rwx", false],
    ["with padding", "v1nCA6TdWEFo0616mBS3R=", false],
    ["with a slash", "v1nCA6TdWEFo0616mBS3/w", false],
  ])("%s: %s", (_, value, valid) => {
    expect(Schema.is(ReceiptToken)(value)).toBe(valid);
  });
});

describe(receiptSnapshotOf, () => {
  it("freezes the paid Bill without the customer's name or the Payment ids", () => {
    const snapshot = receiptSnapshotOf(paid);

    expect(Schema.encodeSync(ReceiptSnapshot)(snapshot)).toStrictEqual({
      venue: paidJson.payload.receipt.venue,
      timeZone: "Asia/Jakarta",
      paidAt: "2026-12-11T14:00:00.000Z",
      businessDay: "2026-12-11",
      lines: paidJson.payload.receipt.lines,
      total: 16_000,
      payments: [{ method: "Cash", amount: 6000 }],
      change: 0,
      tip: 0,
      balanceOwed: 10_000,
      writeOff: null,
    });
    expect(
      JSON.stringify(Schema.encodeSync(ReceiptSnapshot)(snapshot))
    ).not.toMatch(/Budi|Pays Friday|payment-1|owed-1/u);
  });
});

const later = {
  ...envelope,
  occurredAt: "2026-12-12T03:00:00.000Z",
};

const owed = {
  balanceOwedId: "owed-1",
  billId: "bill-1",
  sessionId: null,
  businessDay: "2026-12-12",
};

const collected = Schema.decodeUnknownSync(BalanceOwedCollected)({
  type: "BalanceOwedCollected.v1",
  id: "01960000-0000-7000-8000-000000000102",
  ...later,
  payload: {
    ...owed,
    paymentId: "payment-2",
    method: "QRIS",
    amount: 4000,
    left: 6000,
  },
});

const writtenOff = Schema.decodeUnknownSync(BalanceOwedWrittenOff)({
  type: "BalanceOwedWrittenOff.v1",
  id: "01960000-0000-7000-8000-000000000103",
  ...later,
  payload: { ...owed, amount: 6000, reason: "Moved away" },
});

/** A Correction as `BillCorrected.v1` carries it in JSON. */
type CorrectionJson = (typeof BillCorrected.Encoded)["payload"]["correction"];

const corrected = (correction: CorrectionJson, total: number) =>
  Schema.decodeUnknownSync(BillCorrected)({
    type: "BillCorrected.v1",
    id: "01960000-0000-7000-8000-000000000104",
    ...later,
    payload: {
      correctionId: "correction-1",
      billId: "bill-1",
      sessionId: null,
      businessDay: "2026-12-12",
      billBusinessDay: "2026-12-11",
      correction,
      reason: "Charged the wrong tea",
      total,
    },
  });

const at = DateTime.makeUnsafe("2026-12-12T03:00:00Z");

describe("the Receipt's history", () => {
  it("lists a collection with what is left", () => {
    expect(receiptEntryOfCollection(collected)).toStrictEqual({
      kind: "collected",
      at,
      method: "QRIS",
      amount: 4000,
      left: 6000,
    });
  });

  it("lists a later Write-off without its reason", () => {
    expect(receiptEntryOfWriteOff(writtenOff)).toStrictEqual({
      kind: "written-off",
      at,
      amount: 6000,
    });
  });

  it.each<[CorrectionJson, unknown]>([
    [
      { kind: "refund", method: "Cash", amount: 2000 },
      { kind: "refund", at, method: "Cash", amount: 2000, total: 16_000 },
    ],
    [
      {
        kind: "extra-payment",
        paymentId: "payment-3",
        method: "Cash",
        amount: 2000,
      },
      {
        kind: "extra-payment",
        at,
        method: "Cash",
        amount: 2000,
        total: 16_000,
      },
    ],
    [
      {
        kind: "payment-method",
        paymentId: "payment-1",
        previous: "Cash",
        method: "QRIS",
        amount: 6000,
      },
      {
        kind: "payment-method",
        at,
        previous: "Cash",
        method: "QRIS",
        amount: 6000,
        total: 16_000,
      },
    ],
  ])("lists a %o Correction without its reason", (correction, entry) => {
    expect(
      receiptEntryOfCorrection(corrected(correction, 16_000))
    ).toStrictEqual(entry);
  });

  it("lists a price fix with the total after it", () => {
    expect(
      receiptEntryOfCorrection(
        corrected({ kind: "price-fix", amount: -1000 }, 15_000)
      )
    ).toStrictEqual({ kind: "price-fix", at, amount: -1000, total: 15_000 });
  });
});

describe(receiptStandingOf, () => {
  const receipt = Schema.decodeUnknownSync(Receipt)({
    ...Schema.encodeSync(ReceiptSnapshot)(receiptSnapshotOf(paid)),
    history: [],
  });

  it("is the paid total and the Balance owed before anything happened", () => {
    expect(receiptStandingOf(receipt)).toStrictEqual({
      total: 16_000,
      owed: Option.some(10_000),
    });
  });

  it("follows each collection, Write-off and price fix in turn", () => {
    expect(
      receiptStandingOf({
        ...receipt,
        history: [
          receiptEntryOfCollection(collected),
          receiptEntryOfCorrection(
            corrected({ kind: "price-fix", amount: -1000 }, 15_000)
          ),
        ],
      })
    ).toStrictEqual({ total: 15_000, owed: Option.some(6000) });

    expect(
      receiptStandingOf({
        ...receipt,
        history: [
          receiptEntryOfCollection(collected),
          receiptEntryOfWriteOff(writtenOff),
        ],
      })
    ).toStrictEqual({ total: 16_000, owed: Option.some(0) });
  });

  it("owes nothing on a Bill paid in full", () => {
    expect(
      receiptStandingOf({ ...receipt, balanceOwed: Option.none() })
    ).toStrictEqual({ total: 16_000, owed: Option.none() });
  });
});
