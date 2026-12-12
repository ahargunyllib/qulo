import { D1Client } from "@effect/sql-d1";
import { Api, ReceiptNotFound } from "@qulo/api";
import { ReceiptToken } from "@qulo/domain";
import { Effect, Option, Schema } from "effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { readReceipt } from "./read.ts";

const isReceiptToken = Schema.is(ReceiptToken);

/**
 * The public Receipt endpoint (ADR 0012). Anyone with the link reads the
 * Receipt, without signing in. A token that isn't one, an unknown one and
 * one whose Receipt hasn't reached D1 yet all get the same 404. Needs D1.
 */
export const layer = HttpApiBuilder.group(
  Api,
  "receipts",
  Effect.fnUntraced(function* (group) {
    const d1 = yield* D1Client.D1Client;

    return group.handle(
      "receipt",
      Effect.fn("api.receipts.receipt")(function* ({ params }) {
        if (!isReceiptToken(params.token)) {
          return yield* new ReceiptNotFound();
        }

        const receipt = yield* readReceipt(params.token).pipe(
          Effect.provideService(D1Client.D1Client, d1),
          Effect.orDie
        );

        return yield* Option.match(receipt, {
          onNone: () => Effect.fail(new ReceiptNotFound()),
          onSome: Effect.succeed,
        });
      })
    );
  })
);
