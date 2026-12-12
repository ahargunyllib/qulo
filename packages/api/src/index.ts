import { HttpApi } from "effect/http-api";

import { AccountApiGroup } from "./account.ts";
import { AuthApiGroup } from "./auth.ts";
import { BalancesOwedApiGroup } from "./balances-owed.ts";
import { BillsApiGroup } from "./bills.ts";
import { BoardApiGroup } from "./board.ts";
import { CorrectionsApiGroup } from "./corrections.ts";
import { CounterSalesApiGroup } from "./counter-sales.ts";
import { DemoApiGroup } from "./demo.ts";
import { InvitesApiGroup } from "./invites.ts";
import { MenuApiGroup } from "./menu.ts";
import { OperatorApiGroup } from "./operator.ts";
import { OrdersApiGroup } from "./orders.ts";
import { PackagesApiGroup } from "./packages.ts";
import { RatesApiGroup } from "./rates.ts";
import { ReceiptsApiGroup } from "./receipts.ts";
import { ReportsApiGroup } from "./reports.ts";
import { ReservationsApiGroup } from "./reservations.ts";
import { SystemApiGroup } from "./system.ts";
import { TablesApiGroup } from "./tables.ts";
import { VenuesApiGroup } from "./venues.ts";

export * from "./account.ts";

export * from "./auth.ts";

export * from "./balances-owed.ts";

export * from "./bills.ts";

export * from "./board.ts";

export * from "./corrections.ts";

export * from "./counter-sales.ts";

export * from "./demo.ts";

export * from "./invites.ts";

export * from "./menu.ts";

export * from "./operator.ts";

export * from "./orders.ts";

export * from "./packages.ts";

export * from "./rates.ts";

export * from "./receipts.ts";

export * from "./reports.ts";

export * from "./reservations.ts";

export * from "./system.ts";

export * from "./tables.ts";

export * from "./venues.ts";

export class Api extends HttpApi.make("Api")
  .add(SystemApiGroup)
  .add(AuthApiGroup)
  .add(DemoApiGroup)
  .add(VenuesApiGroup)
  .add(BoardApiGroup)
  .add(ReservationsApiGroup)
  .add(TablesApiGroup)
  .add(PackagesApiGroup)
  .add(MenuApiGroup)
  .add(OrdersApiGroup)
  .add(CounterSalesApiGroup)
  .add(BillsApiGroup)
  .add(BalancesOwedApiGroup)
  .add(CorrectionsApiGroup)
  .add(ReportsApiGroup)
  .add(RatesApiGroup)
  .add(InvitesApiGroup)
  .add(AccountApiGroup)
  .add(ReceiptsApiGroup)
  .add(OperatorApiGroup) {}
