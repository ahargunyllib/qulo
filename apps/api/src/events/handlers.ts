import { D1Client } from "@effect/sql-d1";
import { Context, Effect, Layer } from "effect";

import * as Cleanup from "../cleanup/handler.ts";
import * as Email from "../email/handler.ts";
import { Mailer } from "../mail/mailer.ts";
import * as Receipts from "../receipts/handler.ts";
import * as Reports from "../reports/handler.ts";
import { InviteSeal } from "../venue/invite-seal.ts";
import type { Handler } from "./handler.ts";

/** Every Handler, in the order the consumer runs them. */
export class Handlers extends Context.Service<Handlers, readonly Handler[]>()(
  "api/events/Handlers"
) {}

/**
 * The Handlers the Worker runs, each writing through D1: `reports` (#102),
 * `receipts` (#103), `email` and `cleanup` (#104). `email` also sends
 * through the Mailer, and opens sealed tokens with the InviteSeal.
 */
export const layer = (options: Email.EmailHandlerOptions) =>
  Layer.effect(
    Handlers,
    Effect.gen(function* () {
      const d1 = yield* D1Client.D1Client;
      const mailer = yield* Mailer;
      const seal = yield* InviteSeal;

      return [
        Reports.make(d1),
        Receipts.make(d1),
        Email.make(d1, mailer, seal, options),
        Cleanup.make(d1),
      ] satisfies readonly Handler[];
    })
  );
