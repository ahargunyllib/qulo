import { Api } from "@qulo/api";
import { Effect } from "effect";
import { Command, Query, UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/** Every Receipt a page has read. "Check again" reads it again. */
const receiptTag = Query.Tag("receipt");

/**
 * A Receipt, for anyone with its link: no sign-in. Fails with
 * `ReceiptNotFound` for an unknown token, and for a Bill paid seconds ago
 * whose Receipt hasn't arrived yet.
 */
export class GetReceipt extends UiHttpApi.QueryService<GetReceipt>()(
  "web/api/GetReceipt",
  {
    api: Api,
    client: ApiClient,
    group: "receipts",
    endpoint: "receipt",
    staleTime: "1 minute",
    tags: [receiptTag],
  }
) {}

/** Reads the Receipt again, such as once it has had time to arrive. */
export class CheckReceiptAgain extends Command.Service<CheckReceiptAgain>()(
  "web/CheckReceiptAgain",
  { invalidates: () => [receiptTag] }
) {
  static readonly layer = this.toLayer(() => Effect.void);
}

/** Opens the browser's print dialog, for a receipt printer or A4. */
export class PrintPage extends Command.Service<PrintPage>()("web/PrintPage") {
  static readonly layer = this.toLayer(() =>
    Effect.sync(() => {
      globalThis.print();
    })
  );
}
