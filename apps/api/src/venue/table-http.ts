import type { VenueTables } from "@qulo/api";
import {
  Api,
  CurrentUser,
  TableInPlay,
  TableNameTaken,
  TableNotFound,
  TableOrderStale,
  TableTypeInUse,
  TableTypeNameTaken,
  TableTypeNotFound,
  VenueNotFound,
} from "@qulo/api";
import type {
  Table,
  TableId,
  TableType,
  TableTypeId,
  VenueId,
} from "@qulo/domain";
import {
  actorOfMembership,
  can,
  CorrelationId,
  manageRates,
  manageTables,
} from "@qulo/domain";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as WideEvent from "../wide-event.ts";
import type { CommandRefused, VenueGone } from "./commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "./http.ts";
import * as Memberships from "./memberships.ts";
import type {
  TableRejected,
  TableTypeInUse as TableTypeStillUsed,
} from "./table-commands.ts";
import {
  ArchiveTable,
  ArchiveTableType,
  ListTables,
  ReorderTables,
  SaveTable,
  SaveTableType,
} from "./table-commands.ts";

type Refusal = CommandRefused | VenueGone | TableRejected | TableTypeStillUsed;

/**
 * Sends Table Commands to a Venue's VenueObject. The Worker never writes
 * Table types or Tables itself (ADR 0002).
 */
export class TableCommands extends Context.Service<
  TableCommands,
  {
    readonly listTables: (
      request: ListTables
    ) => Effect.Effect<VenueTables, Refusal>;
    readonly saveTableType: (
      command: SaveTableType
    ) => Effect.Effect<TableType, Refusal>;
    readonly archiveTableType: (
      command: ArchiveTableType
    ) => Effect.Effect<TableTypeId, Refusal>;
    readonly saveTable: (command: SaveTable) => Effect.Effect<Table, Refusal>;
    readonly archiveTable: (
      command: ArchiveTable
    ) => Effect.Effect<TableId, Refusal>;
    readonly reorderTables: (
      command: ReorderTables
    ) => Effect.Effect<readonly Table[], Refusal>;
  }
>()("api/venue/TableCommands") {}

/** Why the VenueObject refused a Table Command, as the API answers it. */
const apiErrorOf = (rejected: TableRejected) => {
  switch (rejected.problem) {
    case "table-type-not-found": {
      return new TableTypeNotFound();
    }

    case "table-not-found": {
      return new TableNotFound();
    }

    case "table-type-name-taken": {
      return new TableTypeNameTaken();
    }

    case "table-name-taken": {
      return new TableNameTaken();
    }

    case "session-running": {
      return new TableInPlay();
    }

    case "order-stale": {
      return new TableOrderStale();
    }

    default: {
      return rejected.problem satisfies never;
    }
  }
};

/**
 * Answers a refusal with its API error, if it is one of `errors`, the ones
 * the endpoint can meet. Any other refusal there is a bug.
 */
const rejectedAs = <S extends Schema.Top>(errors: S) => {
  const isExpected = Schema.is(errors);

  return (rejected: TableRejected) => {
    const error = apiErrorOf(rejected);

    return isExpected(error) ? Effect.fail(error) : Effect.die(rejected);
  };
};

const handlers = HttpApiBuilder.group(
  Api,
  "tables",
  Effect.fnUntraced(function* (group) {
    const commands = yield* TableCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * The Venue, if the User is its Member in D1 and `can()` lets them manage
     * Tables there. A non-Member gets the same 404 as a Venue that doesn't
     * exist. The VenueObject checks again from its own tables.
     */
    const managing = Effect.fn("api.tables.managing")(function* (
      venueId: VenueId,
      setsRate: boolean
    ) {
      const { user } = yield* CurrentUser;
      const found = yield* memberships.find({ userId: user.id, venueId });

      yield* WideEvent.annotate({ venue_id: venueId });

      if (Option.isNone(found)) {
        return yield* new VenueNotFound();
      }

      const facts = yield* memberships.venueFacts(venueId);

      const actor = actorOfMembership(found.value);

      yield* allowedOrNotAllowed(can(actor, manageTables, facts));

      // A new Table type's rate is a Rate rule, so it needs manage-rates too.
      if (setsRate) {
        yield* allowedOrNotAllowed(can(actor, manageRates, facts));
      }

      return { venueId: found.value.venue.id, actorId: user.id };
    });

    /** The Venue and actor, with a new correlation id for a Command. */
    const command = Effect.fn("api.tables.command")(function* (
      venueId: VenueId,
      setsRate: boolean
    ) {
      const who = yield* managing(venueId, setsRate);
      const correlationId = CorrelationId.make(yield* random.uuidV4());

      yield* WideEvent.annotate({ correlation_id: correlationId });

      return { ...who, correlationId };
    });

    return group.handleAll({
      list: Effect.fn("api.tables.list")(function* ({ params }) {
        const who = yield* managing(params.venueId, false);

        return yield* commands.listTables(new ListTables(who)).pipe(
          Effect.catchTags({
            CommandRefused: notAllowed,
            VenueGone: venueGone,
            // Listing refuses nothing else.
            TableRejected: Effect.die,
            TableTypeInUse: Effect.die,
          })
        );
      }, Effect.scoped),
      addTableType: Effect.fn("api.tables.addTableType")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .saveTableType(
            new SaveTableType({
              ...(yield* command(
                params.venueId,
                Option.isSome(payload.hourlyRate)
              )),
              tableTypeId: Option.none(),
              name: payload.name,
              hourlyRate: payload.hourlyRate,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              TableRejected: rejectedAs(TableTypeNameTaken),
              TableTypeInUse: Effect.die,
            })
          );
      }, Effect.scoped),
      renameTableType: Effect.fn("api.tables.renameTableType")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .saveTableType(
            new SaveTableType({
              ...(yield* command(params.venueId, false)),
              tableTypeId: Option.some(params.tableTypeId),
              name: payload.name,
              hourlyRate: Option.none(),
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              TableRejected: rejectedAs(
                Schema.Union([TableTypeNotFound, TableTypeNameTaken])
              ),
              TableTypeInUse: Effect.die,
            })
          );
      }, Effect.scoped),
      archiveTableType: Effect.fn("api.tables.archiveTableType")(function* ({
        params,
      }) {
        yield* commands
          .archiveTableType(
            new ArchiveTableType({
              ...(yield* command(params.venueId, false)),
              tableTypeId: params.tableTypeId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              TableRejected: rejectedAs(TableTypeNotFound),
              TableTypeInUse: (used) =>
                Effect.fail(new TableTypeInUse({ tables: used.tables })),
            })
          );
      }, Effect.scoped),
      addTable: Effect.fn("api.tables.addTable")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .saveTable(
            new SaveTable({
              ...(yield* command(params.venueId, false)),
              tableId: Option.none(),
              name: payload.name,
              tableTypeId: payload.tableTypeId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              TableRejected: rejectedAs(
                Schema.Union([TableTypeNotFound, TableNameTaken])
              ),
              TableTypeInUse: Effect.die,
            })
          );
      }, Effect.scoped),
      editTable: Effect.fn("api.tables.editTable")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .saveTable(
            new SaveTable({
              ...(yield* command(params.venueId, false)),
              tableId: Option.some(params.tableId),
              name: payload.name,
              tableTypeId: payload.tableTypeId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              TableRejected: rejectedAs(
                Schema.Union([
                  TableNotFound,
                  TableTypeNotFound,
                  TableNameTaken,
                  TableInPlay,
                ])
              ),
              TableTypeInUse: Effect.die,
            })
          );
      }, Effect.scoped),
      archiveTable: Effect.fn("api.tables.archiveTable")(function* ({
        params,
      }) {
        yield* commands
          .archiveTable(
            new ArchiveTable({
              ...(yield* command(params.venueId, false)),
              tableId: params.tableId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              TableRejected: rejectedAs(
                Schema.Union([TableNotFound, TableInPlay])
              ),
              TableTypeInUse: Effect.die,
            })
          );
      }, Effect.scoped),
      reorderTables: Effect.fn("api.tables.reorderTables")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .reorderTables(
            new ReorderTables({
              ...(yield* command(params.venueId, false)),
              tableIds: payload.tableIds,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              TableRejected: rejectedAs(TableOrderStale),
              TableTypeInUse: Effect.die,
            })
          );
      }, Effect.scoped),
    });
  })
);

/** The `tables` endpoints. Needs TableCommands, a SQL client on D1 and SecureRandom. */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
