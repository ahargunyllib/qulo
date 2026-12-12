import { Api } from "@qulo/api";
import { Query, UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/** The dead-letter list. A replay changes one of its rows. */
const deadLettersTag = Query.Tag("dead-letters");

/**
 * The dead letters, newest first, for an Operator. Fails with
 * `OperatorNotFound` for anyone else, signed out included.
 */
export class ListDeadLetters extends UiHttpApi.QueryService<ListDeadLetters>()(
  "web/api/ListDeadLetters",
  {
    api: Api,
    client: ApiClient,
    group: "operator",
    endpoint: "deadLetters",
    staleTime: "10 seconds",
    tags: [deadLettersTag],
  }
) {}

/**
 * Sends a dead letter to `qulo-events` again and marks it replayed. The list
 * reloads. Fails with `OperatorNotFound`, `DeadLetterNotFound`,
 * `DeadLetterReplayed` or `ReplayFailed`.
 */
export class ReplayDeadLetter extends UiHttpApi.CommandService<ReplayDeadLetter>()(
  "web/api/ReplayDeadLetter",
  {
    api: Api,
    client: ApiClient,
    group: "operator",
    endpoint: "replay",
    invalidates: () => [deadLettersTag],
  }
) {}
