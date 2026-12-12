import { D1Client } from "@effect/sql-d1";
import type { BusinessDay, VenueId } from "@qulo/domain";
import {
  demoEmailOf,
  demoHistory,
  demoVisitorName,
  Email,
  User,
  UserId,
} from "@qulo/domain";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlSchema } from "effect/sql";

import type { DemoVenueSeeded } from "../venue/demo-commands.ts";
import * as WideEvent from "../wide-event.ts";

/**
 * A Demo venue's rows in D1 that no VenueObject writes: its temporary User,
 * and two weeks of past sales in the `reports` Read models
 * (docs/architecture.md#demo-venues).
 */
export class Visitors extends Context.Service<
  Visitors,
  {
    /**
     * How many visitors aren't deleted yet: one per Demo venue made in the
     * last 24 hours, for the daily cap. A visitor who deleted their Demo
     * venue still counts until cron deletes them.
     */
    readonly active: (now: DateTime.Utc) => Effect.Effect<number>;
    /** A new temporary User, deleted by cron at `expiresAt`. */
    readonly add: (input: {
      readonly id: UserId;
      readonly now: DateTime.Utc;
      readonly expiresAt: DateTime.Utc;
    }) => Effect.Effect<User>;
    /**
     * Writes the Demo venue's past sales into the `reports` Read models in
     * one D1 batch of five statements, whatever the history holds. Each row
     * is keyed, so a repeat changes nothing.
     */
    readonly writeHistory: (input: {
      readonly venueId: VenueId;
      readonly today: BusinessDay;
      readonly seeded: DemoVenueSeeded;
    }) => Effect.Effect<void>;
  }
>()("api/demo/Visitors") {}

export const layer = Layer.effect(
  Visitors,
  Effect.gen(function* () {
    const d1 = yield* D1Client.D1Client;

    const countActive = SqlSchema.findOne({
      Request: Schema.String,
      Result: Schema.Struct({ visitors: Schema.Int }),
      execute: (now) =>
        d1`SELECT COUNT(*) AS visitors FROM users WHERE expires_at > ${now}`,
    });

    return Visitors.of({
      active: (now) =>
        countActive(DateTime.formatIso(now)).pipe(
          Effect.map((row) => row.visitors),
          Effect.orDie
        ),

      add: Effect.fn("Visitors.add")(function* (input) {
        const email = Email.make(demoEmailOf(input.id));

        yield* d1`INSERT INTO users (id, email, name, created_at, expires_at)
          VALUES (${input.id}, ${email}, ${demoVisitorName},
                  ${DateTime.formatIso(input.now)},
                  ${DateTime.formatIso(input.expiresAt)})`.pipe(Effect.orDie);

        return new User({
          id: UserId.make(input.id),
          email,
          name: Option.some(demoVisitorName),
          createdAt: input.now,
        });
      }),

      writeHistory: Effect.fn("Visitors.writeHistory")(function* (input) {
        const { venueId, seeded } = input;

        const history = demoHistory({
          today: input.today,
          tables: seeded.tables,
          items: seeded.menuItems,
          seed: venueId,
        });

        // The real Handlers name a Table or Menu item from an Event id. An
        // empty one is older than any, so the next Event renames it.
        const namedBy = "";

        yield* d1
          .batch([
            d1`INSERT INTO report_daily_revenue (
                 venue_id, business_day, bills, table_time, food_and_drinks,
                 discount, service_charge, tax, included_tax, rounding, total,
                 tips, owed_at_close, written_off_at_close, collected,
                 written_off_later)
               SELECT ${venueId}, json_extract(day.value, '$.businessDay'),
                 json_extract(day.value, '$.bills'),
                 json_extract(day.value, '$.tableTime'),
                 json_extract(day.value, '$.foodAndDrinks'),
                 json_extract(day.value, '$.discount'),
                 json_extract(day.value, '$.serviceCharge'),
                 json_extract(day.value, '$.tax'),
                 json_extract(day.value, '$.includedTax'),
                 json_extract(day.value, '$.rounding'),
                 json_extract(day.value, '$.total'),
                 json_extract(day.value, '$.tips'),
                 json_extract(day.value, '$.owedAtClose'),
                 json_extract(day.value, '$.writtenOffAtClose'),
                 json_extract(day.value, '$.collected'),
                 json_extract(day.value, '$.writtenOffLater')
               FROM json_each(${JSON.stringify(history.revenue)}) day
               WHERE true
               ON CONFLICT (venue_id, business_day) DO NOTHING`,
            d1`INSERT INTO report_item_sales (
                 venue_id, business_day, menu_item_id, name, named_by,
                 quantity, amount)
               SELECT ${venueId}, json_extract(sale.value, '$.businessDay'),
                 json_extract(sale.value, '$.menuItemId'),
                 json_extract(sale.value, '$.name'), ${namedBy},
                 json_extract(sale.value, '$.quantity'),
                 json_extract(sale.value, '$.amount')
               FROM json_each(${JSON.stringify(history.itemSales)}) sale
               WHERE true
               ON CONFLICT (venue_id, business_day, menu_item_id) DO NOTHING`,
            d1`INSERT INTO report_table_usage (
                 venue_id, session_id, table_id, business_day, minutes)
               SELECT ${venueId}, json_extract(usage.value, '$.sessionId'),
                 json_extract(usage.value, '$.tableId'),
                 json_extract(usage.value, '$.businessDay'),
                 json_extract(usage.value, '$.minutes')
               FROM json_each(${JSON.stringify(history.tableUsage)}) usage
               WHERE true
               ON CONFLICT (venue_id, session_id, table_id) DO NOTHING`,
            d1`INSERT INTO report_tables (venue_id, table_id, name, named_by)
               SELECT ${venueId}, json_extract(named.value, '$.id'),
                 json_extract(named.value, '$.name'), ${namedBy}
               FROM json_each(${JSON.stringify(seeded.tables)}) named
               WHERE true
               ON CONFLICT (venue_id, table_id) DO NOTHING`,
            d1`INSERT INTO report_corrections (
                 venue_id, correction_id, business_day, bill_id,
                 bill_business_day, kind, amount, method, total, occurred_at)
               SELECT ${venueId}, json_extract(fix.value, '$.correctionId'),
                 json_extract(fix.value, '$.businessDay'),
                 json_extract(fix.value, '$.billId'),
                 json_extract(fix.value, '$.businessDay'), 'refund',
                 json_extract(fix.value, '$.amount'),
                 json_extract(fix.value, '$.method'),
                 json_extract(fix.value, '$.total'),
                 json_extract(fix.value, '$.businessDay') || 'T15:00:00.000Z'
               FROM json_each(${JSON.stringify(history.corrections)}) fix
               WHERE true
               ON CONFLICT (venue_id, correction_id) DO NOTHING`,
          ])
          .pipe(Effect.orDie);

        yield* WideEvent.annotate({
          history_days: history.revenue.length,
          history_sessions: history.tableUsage.length,
        });
      }, Effect.scoped),
    });
  })
);
