import type { VenuePackages } from "@qulo/api";
import {
  Api,
  CurrentUser,
  PackageNameTaken,
  PackageNotFound,
  TableTypeNotFound,
  VenueNotFound,
} from "@qulo/api";
import type { Package, PackageId, VenueId } from "@qulo/domain";
import {
  actorOfMembership,
  can,
  CorrelationId,
  manageRates,
} from "@qulo/domain";
import { Context, Effect, Layer, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as WideEvent from "../wide-event.ts";
import type { CommandRefused, VenueGone } from "./commands.ts";
import * as ExplainInvalidRequest from "./explain-invalid-request.ts";
import { allowedOrNotAllowed, notAllowed, venueGone } from "./http.ts";
import * as Memberships from "./memberships.ts";
import type { PackageRejected } from "./package-commands.ts";
import {
  ArchivePackage,
  ListPackages,
  SavePackage,
} from "./package-commands.ts";

type Refusal = CommandRefused | VenueGone | PackageRejected;

/**
 * Sends Package Commands to a Venue's VenueObject. The Worker never writes
 * Packages itself (ADR 0002).
 */
export class PackageCommands extends Context.Service<
  PackageCommands,
  {
    readonly listPackages: (
      request: ListPackages
    ) => Effect.Effect<VenuePackages, Refusal>;
    readonly savePackage: (
      command: SavePackage
    ) => Effect.Effect<Package, Refusal>;
    readonly archivePackage: (
      command: ArchivePackage
    ) => Effect.Effect<PackageId, Refusal>;
  }
>()("api/venue/PackageCommands") {}

/** Why the VenueObject refused a Package Command, as the API answers it. */
const apiErrorOf = (rejected: PackageRejected) => {
  switch (rejected.problem) {
    case "package-not-found": {
      return new PackageNotFound();
    }

    case "table-type-not-found": {
      return new TableTypeNotFound();
    }

    case "package-name-taken": {
      return new PackageNameTaken();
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

  return (rejected: PackageRejected) => {
    const error = apiErrorOf(rejected);

    return isExpected(error) ? Effect.fail(error) : Effect.die(rejected);
  };
};

const handlers = HttpApiBuilder.group(
  Api,
  "packages",
  Effect.fnUntraced(function* (group) {
    const commands = yield* PackageCommands;
    const memberships = yield* Memberships.Memberships;
    const random = yield* SecureRandom.SecureRandom;

    /**
     * The Venue, if the User is its Member in D1 and `can()` lets them manage
     * rates there. A non-Member gets the same 404 as a Venue that doesn't
     * exist. The VenueObject checks again from its own tables.
     */
    const managing = Effect.fn("api.packages.managing")(function* (
      venueId: VenueId
    ) {
      const { user } = yield* CurrentUser;
      const found = yield* memberships.find({ userId: user.id, venueId });

      yield* WideEvent.annotate({ venue_id: venueId });

      if (Option.isNone(found)) {
        return yield* new VenueNotFound();
      }

      const facts = yield* memberships.venueFacts(venueId);

      yield* allowedOrNotAllowed(
        can(actorOfMembership(found.value), manageRates, facts)
      );

      return { venueId: found.value.venue.id, actorId: user.id };
    });

    /** The Venue and actor, with a new correlation id for a Command. */
    const command = Effect.fn("api.packages.command")(function* (
      venueId: VenueId
    ) {
      const who = yield* managing(venueId);
      const correlationId = CorrelationId.make(yield* random.uuidV4());

      yield* WideEvent.annotate({ correlation_id: correlationId });

      return { ...who, correlationId };
    });

    return group.handleAll({
      list: Effect.fn("api.packages.list")(function* ({ params }) {
        const who = yield* managing(params.venueId);

        return yield* commands.listPackages(new ListPackages(who)).pipe(
          Effect.catchTags({
            CommandRefused: notAllowed,
            VenueGone: venueGone,
            // Listing refuses nothing else.
            PackageRejected: Effect.die,
          })
        );
      }, Effect.scoped),
      addPackage: Effect.fn("api.packages.addPackage")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .savePackage(
            new SavePackage({
              ...(yield* command(params.venueId)),
              packageId: Option.none(),
              input: payload,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              PackageRejected: rejectedAs(
                Schema.Union([TableTypeNotFound, PackageNameTaken])
              ),
            })
          );
      }, Effect.scoped),
      editPackage: Effect.fn("api.packages.editPackage")(function* ({
        params,
        payload,
      }) {
        return yield* commands
          .savePackage(
            new SavePackage({
              ...(yield* command(params.venueId)),
              packageId: Option.some(params.packageId),
              input: payload,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              PackageRejected: rejectedAs(
                Schema.Union([
                  PackageNotFound,
                  TableTypeNotFound,
                  PackageNameTaken,
                ])
              ),
            })
          );
      }, Effect.scoped),
      archivePackage: Effect.fn("api.packages.archivePackage")(function* ({
        params,
      }) {
        yield* commands
          .archivePackage(
            new ArchivePackage({
              ...(yield* command(params.venueId)),
              packageId: params.packageId,
            })
          )
          .pipe(
            Effect.catchTags({
              CommandRefused: notAllowed,
              VenueGone: venueGone,
              PackageRejected: rejectedAs(PackageNotFound),
            })
          );
      }, Effect.scoped),
    });
  })
);

/** The `packages` endpoints. Needs PackageCommands, a SQL client on D1 and SecureRandom. */
export const layer = handlers.pipe(
  Layer.provide(Memberships.layer),
  Layer.provideMerge(ExplainInvalidRequest.layer)
);
