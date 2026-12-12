import { Duration, Option, Schema } from "effect";

import { BusinessDay } from "./business-day.ts";
import { weekdays } from "./pricing/rate-rules.ts";
import type { Revenue } from "./report.ts";
import { noRevenue } from "./report.ts";
import { Timestamp } from "./user.ts";
import { suggestedVenueSettings } from "./venue-settings.ts";
import type { VenueSettings } from "./venue-settings.ts";

/**
 * A Demo venue's seed and history (docs/architecture.md#demo-venues). Pure
 * data: the VenueObject sets the Venue up from it through the same Commands
 * a Member would use, and the Worker writes the history into the `reports`
 * Read models.
 */

/** How long a Demo venue, its visitor and their auth session last. */
export const demoLifetime = Duration.hours(24);

/**
 * The most Demo venues created in a rolling 24 hours, for every visitor
 * together. Each one writes about 450 D1 rows and the cleanup sweep later
 * deletes them, so 40 a day stays under a fifth of D1's daily writes.
 */
export const demoVenuesPerDay = 40;

/** How many Business days of past sales a Demo venue starts with. */
export const demoHistoryDays = 14;

/** The name a Demo venue's temporary User goes by. */
export const demoVisitorName = "Demo visitor";

/**
 * The temporary User's email. `.invalid` is reserved (RFC 2606), so no mail
 * can ever reach it, and it can't clash with a real address.
 */
export const demoEmailOf = (userId: string) => `demo-${userId}@demo.invalid`;

/** When a Demo venue made at `createdAt` is deleted. */
export const DemoExpiry = Schema.Struct({ expiresAt: Timestamp });

export type DemoExpiry = typeof DemoExpiry.Type;

export const demoVenueName = "Qulo Demo Hall";

/** The suggested answers, with a Receipt that says it's a demo. */
export const demoSettings: VenueSettings = {
  ...suggestedVenueSettings,
  receiptFooter: Option.some("A Qulo demo. Nothing here is real."),
};

/** Minutes after local midnight. */
const at = (hour: number, minute = 0) => hour * 60 + minute;

/** A Table type of the Demo venue: its Tables and its day and night rates. */
export interface DemoTableType {
  readonly name: string;
  readonly tables: readonly string[];
  readonly dayRate: number;
  readonly nightRate: number;
}

export const demoTableTypes: readonly DemoTableType[] = [
  {
    name: "Regular",
    tables: ["1", "2", "3", "4", "5", "6", "7", "8"],
    dayRate: 35_000,
    nightRate: 45_000,
  },
  {
    name: "VIP",
    tables: ["VIP 1", "VIP 2"],
    dayRate: 70_000,
    nightRate: 90_000,
  },
];

/** Day from 10:00 to 18:00, night from 18:00 to 10:00, every day. */
export const demoWeekly = (tableType: DemoTableType) => [
  {
    days: [...weekdays],
    start: at(10),
    end: at(18),
    hourlyRate: tableType.dayRate,
  },
  {
    days: [...weekdays],
    start: at(18),
    end: at(10),
    hourlyRate: tableType.nightRate,
  },
];

export const demoPackage = {
  name: "2 hours",
  tableType: "Regular",
  minutes: 120,
  price: 80_000,
  hourlyRate: 45_000,
} as const;

export interface DemoMenuCategory {
  readonly name: string;
  readonly items: readonly { readonly name: string; readonly price: number }[];
}

export const demoMenu: readonly DemoMenuCategory[] = [
  {
    name: "Drinks",
    items: [
      { name: "Es teh manis", price: 8000 },
      { name: "Kopi susu", price: 15_000 },
      { name: "Es jeruk", price: 10_000 },
      { name: "Air mineral", price: 6000 },
      { name: "Cola", price: 12_000 },
    ],
  },
  {
    name: "Food",
    items: [
      { name: "Indomie goreng", price: 15_000 },
      { name: "Nasi goreng", price: 25_000 },
      { name: "Roti bakar", price: 18_000 },
    ],
  },
  {
    name: "Snacks",
    items: [
      { name: "Kentang goreng", price: 20_000 },
      { name: "Pisang goreng", price: 15_000 },
      { name: "Kacang", price: 10_000 },
    ],
  },
];

/** An Order of a seeded Session, some minutes after it started. */
export interface DemoOrder {
  readonly item: string;
  readonly quantity: number;
  readonly minutesIn: number;
}

/**
 * A Session the Demo venue is playing when the visitor arrives, by how many
 * minutes ago it started. A move or a stop happens some minutes ago too.
 */
export interface DemoPlay {
  readonly table: string;
  readonly startedMinutesAgo: number;
  readonly package?: boolean;
  readonly movedTo?: { readonly table: string; readonly minutesAgo: number };
  readonly stoppedMinutesAgo?: number;
  readonly orders: readonly DemoOrder[];
}

/**
 * What the Board shows: Tables playing, one Package session near its end
 * (the warning comes 5 minutes before), one Session that moved to VIP, one
 * awaiting payment, and Tables 4, 7 and VIP 1 Free to start.
 */
export const demoPlays: readonly DemoPlay[] = [
  {
    table: "1",
    startedMinutesAgo: 95,
    orders: [
      { item: "Es teh manis", quantity: 2, minutesIn: 5 },
      { item: "Kentang goreng", quantity: 1, minutesIn: 40 },
    ],
  },
  {
    table: "3",
    startedMinutesAgo: 117,
    package: true,
    orders: [{ item: "Kopi susu", quantity: 2, minutesIn: 10 }],
  },
  {
    table: "2",
    startedMinutesAgo: 70,
    movedTo: { table: "VIP 2", minutesAgo: 25 },
    orders: [
      { item: "Cola", quantity: 3, minutesIn: 8 },
      { item: "Nasi goreng", quantity: 1, minutesIn: 50 },
    ],
  },
  { table: "5", startedMinutesAgo: 12, orders: [] },
  {
    table: "6",
    startedMinutesAgo: 130,
    stoppedMinutesAgo: 4,
    orders: [
      { item: "Es teh manis", quantity: 3, minutesIn: 6 },
      { item: "Indomie goreng", quantity: 2, minutesIn: 60 },
    ],
  },
];

/** A Table Reserved for later, with its note. */
export const demoReservation = {
  table: "8",
  note: "Budi, 4 people",
  minutesAgo: 30,
} as const;

// ---------------------------------------------------------------------------
// History

/** A Table of the Demo venue as the history needs it. */
export interface DemoHistoryTable {
  readonly id: string;
  readonly name: string;
  /** The name of its Table type, one of `demoTableTypes`. */
  readonly tableType: string;
}

/**
 * The average of a Table type's day and night rates, and how often its
 * Tables are picked: a VIP Table plays about half as often.
 */
const historyTermsOf = (tableType: string) => {
  const found = demoTableTypes.find((entry) => entry.name === tableType);

  return found === undefined
    ? { hourlyRate: 0, weight: 0 }
    : {
        hourlyRate: (found.dayRate + found.nightRate) / 2,
        weight: found.name === "VIP" ? 1 : 2,
      };
};

export interface DemoHistoryItem {
  readonly id: string;
  readonly name: string;
  readonly price: number;
}

/** One row of `report_item_sales`. */
export interface DemoItemSale {
  readonly businessDay: BusinessDay;
  readonly menuItemId: string;
  readonly name: string;
  readonly quantity: number;
  readonly amount: number;
}

/** One row of `report_table_usage`. */
export interface DemoTableUsage {
  readonly businessDay: BusinessDay;
  readonly sessionId: string;
  readonly tableId: string;
  readonly minutes: number;
}

/** One row of `report_corrections`: a refund. */
export interface DemoCorrection {
  readonly correctionId: string;
  readonly businessDay: BusinessDay;
  readonly billId: string;
  readonly amount: number;
  readonly method: string;
  readonly total: number;
}

export interface DemoHistory {
  readonly revenue: readonly (Revenue & {
    readonly businessDay: BusinessDay;
  })[];
  readonly itemSales: readonly DemoItemSale[];
  readonly tableUsage: readonly DemoTableUsage[];
  readonly corrections: readonly DemoCorrection[];
}

/**
 * A small, seeded random source, so a Venue's history is the same each
 * time: a linear congruential generator, which is plenty for made-up sales.
 */
const randomOf = (seed: string) => {
  const modulus = 2_147_483_648;
  let state = 0;

  for (const char of seed) {
    state = (state * 31 + (char.codePointAt(0) ?? 0)) % modulus;
  }

  return () => {
    state = (state * 1_103_515_245 + 12_345) % modulus;

    return state / modulus;
  };
};

/** The Business day `days` before `day`. */
export const daysBefore = (day: BusinessDay, days: number): BusinessDay => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - days);

  return BusinessDay.make(date.toISOString().slice(0, 10));
};

/** Whole rupiah for `minutes` at an hourly rate, rounded up to 15 minutes. */
const tableTimeOf = (minutes: number, hourlyRate: number) =>
  Math.round((Math.ceil(minutes / 15) * 15 * hourlyRate) / 60);

/**
 * Two weeks of past sales for a Demo venue: the `demoHistoryDays` Business
 * days before `today`, with more play on Fridays and Saturdays. Each day's
 * revenue is the sum of its Sessions and its food and drinks, so the report
 * adds up. One Bill had a Tip, one left a Balance owed that was collected two
 * days later, and one had a refund.
 */
export const demoHistory = (input: {
  readonly today: BusinessDay;
  readonly tables: readonly DemoHistoryTable[];
  readonly items: readonly DemoHistoryItem[];
  readonly seed: string;
}): DemoHistory => {
  const random = randomOf(input.seed);

  const between = (low: number, high: number) =>
    low + Math.floor(random() * (high - low + 1));

  const tables = input.tables.map((table) => ({
    ...table,
    ...historyTermsOf(table.tableType),
  }));

  const totalWeight = tables.reduce((sum, table) => sum + table.weight, 0);

  const pickTable = () => {
    let left = random() * totalWeight;

    for (const table of tables) {
      left -= table.weight;

      if (left < 0) {
        return table;
      }
    }

    return tables.at(-1);
  };

  const revenue: (Revenue & { readonly businessDay: BusinessDay })[] = [];
  const itemSales: DemoItemSale[] = [];
  const tableUsage: DemoTableUsage[] = [];
  const corrections: DemoCorrection[] = [];

  for (let back = demoHistoryDays; back >= 1; back -= 1) {
    const businessDay = daysBefore(input.today, back);
    const weekday = new Date(`${businessDay}T00:00:00Z`).getUTCDay();
    const busy = weekday === 5 || weekday === 6;
    const sessions = busy ? between(11, 14) : between(6, 10);

    let tableTime = 0;
    const sold = new Map<string, number>();

    for (let index = 0; index < sessions; index += 1) {
      const table = pickTable();

      if (table === undefined) {
        break;
      }

      const minutes = between(45, 180);
      tableTime += tableTimeOf(minutes, table.hourlyRate);
      tableUsage.push({
        businessDay,
        sessionId: `demo-${businessDay}-${index}`,
        tableId: table.id,
        minutes,
      });

      for (let order = between(0, 4); order > 0; order -= 1) {
        const item = input.items[between(0, input.items.length - 1)];

        if (item !== undefined) {
          sold.set(item.id, (sold.get(item.id) ?? 0) + between(1, 3));
        }
      }
    }

    // A few Counter sales: drinks and snacks bought at the counter.
    const counterSales = between(1, 3);

    for (let index = 0; index < counterSales; index += 1) {
      const item = input.items[between(0, input.items.length - 1)];

      if (item !== undefined) {
        sold.set(item.id, (sold.get(item.id) ?? 0) + 1);
      }
    }

    let foodAndDrinks = 0;

    for (const item of input.items) {
      const quantity = sold.get(item.id) ?? 0;

      if (quantity > 0) {
        foodAndDrinks += quantity * item.price;
        itemSales.push({
          businessDay,
          menuItemId: item.id,
          name: item.name,
          quantity,
          amount: quantity * item.price,
        });
      }
    }

    // Every few days a regular gets Rp10,000 off their food and drinks.
    const discount = back % 4 === 0 ? Math.min(10_000, foodAndDrinks) : 0;
    const sales = tableTime + foodAndDrinks - discount;

    revenue.push({
      ...noRevenue,
      businessDay,
      bills: sessions + counterSales,
      tableTime,
      foodAndDrinks: foodAndDrinks - discount,
      discount,
      total: sales,
      tips: busy ? 20_000 : 0,
      owedAtClose: back === 6 ? 30_000 : 0,
      collected: back === 4 ? 30_000 : 0,
    });

    if (back === 3) {
      corrections.push({
        correctionId: `demo-refund-${businessDay}`,
        businessDay,
        billId: `demo-bill-${businessDay}`,
        amount: 15_000,
        method: "Cash",
        total: 85_000,
      });
    }
  }

  return { revenue, itemSales, tableUsage, corrections };
};
