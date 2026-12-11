import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/**
 * Marks a Table as Reserved, Free or Playing, with an optional note, or
 * changes the note of one already Reserved. The live Board pushes the
 * change, so no query is invalidated.
 */
export class ReserveTable extends UiHttpApi.CommandService<ReserveTable>()(
  "web/api/ReserveTable",
  {
    api: Api,
    client: ApiClient,
    group: "reservations",
    endpoint: "reserveTable",
  }
) {}

/** Clears a Table's Reserved flag. */
export class ClearReservation extends UiHttpApi.CommandService<ClearReservation>()(
  "web/api/ClearReservation",
  {
    api: Api,
    client: ApiClient,
    group: "reservations",
    endpoint: "clearReservation",
  }
) {}
