import { VenuePackages } from "@qulo/api";
import {
  can,
  CorrelationId,
  manageRates,
  Package,
  PackageArchived,
  PackageId,
  PackageInput,
  packageNameTaken,
  PackageSaved,
  sameTerms,
  termsOf,
  UserId,
  VenueId,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { actorOf } from "./actors.ts";
import {
  appendEvents,
  CommandRefused,
  iso,
  loadSettings,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueGone,
} from "./commands.ts";
import { insertPackage, loadPackages, updatePackage } from "./package-rows.ts";
import { envelopeOf } from "./table-commands.ts";
import { loadTableTypes } from "./table-rows.ts";

/**
 * The Package can't be saved or archived.
 *
 * - `package-not-found`: no active Package has this id.
 * - `table-type-not-found`: no active Table type has this id.
 * - `package-name-taken`: another active Package of the Table type has the
 *   name.
 */
export class PackageRejected extends Schema.TaggedError<PackageRejected>()(
  "PackageRejected",
  {
    problem: Schema.Literals([
      "package-not-found",
      "table-type-not-found",
      "package-name-taken",
    ]),
  }
) {}

/** The active Packages and Table types, for an actor who can manage rates. */
export class ListPackages extends Schema.Class<ListPackages>("ListPackages")({
  venueId: VenueId,
  actorId: UserId,
}) {}

/**
 * Save Package: add one, or edit one when `packageId` is set. The actor
 * sends its name and terms.
 */
export class SavePackage extends Schema.Class<SavePackage>("SavePackage")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  packageId: Schema.OptionFromNullOr(PackageId),
  input: PackageInput,
}) {}

/** Archive Package: new Sessions can't start with it any more. */
export class ArchivePackage extends Schema.Class<ArchivePackage>(
  "ArchivePackage"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  packageId: PackageId,
}) {}

/**
 * Every Command here starts the same way: it names itself in the logs,
 * resolves the actor from the VenueObject's own tables and checks
 * `manage-rates` through `can()`.
 */
const allowed = Effect.fn("VenueObject.manageRates")(function* (
  request: { readonly venueId: VenueId; readonly actorId: UserId },
  annotations: Readonly<Record<string, string>>
) {
  yield* WideEvent.annotate({
    venue_id: request.venueId,
    actor_id: request.actorId,
    ...annotations,
  });

  const actor = yield* actorOf(request.actorId);

  yield* refuseUnless(can(actor, manageRates, yield* loadVenueFacts()));
});

/**
 * The active Packages, the active Table types they can belong to, and how
 * the Venue prices time after a Package. Seeing them goes with managing them.
 */
export const listPackages = Effect.fn("VenueObject.listPackages")(function* (
  request: ListPackages
) {
  yield* allowed(request, {});

  return {
    tableTypes: yield* loadTableTypes(),
    packages: yield* loadPackages(),
    packageOvertime: (yield* loadSettings()).packageOvertime,
  };
}, Effect.scoped);

/**
 * Save Package. Writes the Package and `PackageSaved.v1` in one transaction.
 * Its Table type must be active, and its name free among the other active
 * Packages of that Table type. An edit that changes nothing writes nothing.
 * Sessions that already started keep the terms they copied.
 */
export const savePackage = Effect.fn("VenueObject.savePackage")(function* (
  command: SavePackage
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  yield* allowed(command, {
    correlation_id: command.correlationId,
    command: "SavePackage",
    package_id: Option.getOrElse(command.packageId, () => "new"),
  });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);
  const newId = PackageId.make(yield* random.uuidV7());

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const packages = yield* loadPackages();

      const previous = Option.match(command.packageId, {
        onNone: () => Option.some(Option.none<Package>()),
        onSome: (id) =>
          Option.map(
            Option.fromNullishOr(packages.find((found) => found.id === id)),
            Option.some
          ),
      });

      if (Option.isNone(previous)) {
        return yield* new PackageRejected({ problem: "package-not-found" });
      }

      const tableTypes = yield* loadTableTypes();

      if (!tableTypes.some((type) => type.id === command.input.tableTypeId)) {
        return yield* new PackageRejected({ problem: "table-type-not-found" });
      }

      const id = Option.getOrElse(command.packageId, () => newId);

      const saved = new Package({
        id,
        name: command.input.name,
        terms: termsOf(command.input),
      });

      if (
        packageNameTaken(
          saved.name,
          saved.terms.tableTypeId,
          packages.filter((other) => other.id !== id)
        )
      ) {
        return yield* new PackageRejected({ problem: "package-name-taken" });
      }

      const before = previous.value;

      if (
        Option.exists(
          before,
          (found) =>
            found.name === saved.name && sameTerms(found.terms, saved.terms)
        )
      ) {
        yield* Effect.logInfo("Package unchanged");

        return saved;
      }

      yield* Option.match(before, {
        onNone: () => insertPackage(saved, iso(now)),
        onSome: () => updatePackage(saved),
      });

      yield* appendEvents([
        PackageSaved.make({
          ...envelope,
          payload: {
            packageId: id,
            name: saved.name,
            terms: saved.terms,
            previous: Option.map(before, (found) => ({
              name: found.name,
              terms: found.terms,
            })),
          },
        }),
      ]);

      yield* WideEvent.annotate({
        event_id: envelope.id,
        package_id: id,
      });
      yield* Effect.logInfo("Package saved");

      return saved;
    })
  );
}, Effect.scoped);

/**
 * Archive Package. Sets `archived_at` and writes `PackageArchived.v1` in one
 * transaction. The row stays, and running and past Sessions keep the terms
 * they copied, so it never waits for a Session to stop.
 */
export const archivePackage = Effect.fn("VenueObject.archivePackage")(
  function* (command: ArchivePackage) {
    const sql = yield* SqlClient.SqlClient;

    yield* allowed(command, {
      correlation_id: command.correlationId,
      command: "ArchivePackage",
      package_id: command.packageId,
    });

    const now = yield* DateTime.now;
    const envelope = yield* envelopeOf(command, now);

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const found = (yield* loadPackages()).find(
          (candidate) => candidate.id === command.packageId
        );

        if (found === undefined) {
          return yield* new PackageRejected({ problem: "package-not-found" });
        }

        yield* sql`UPDATE packages SET archived_at = ${iso(now)}
                   WHERE id = ${found.id}`;
        yield* appendEvents([
          PackageArchived.make({
            ...envelope,
            payload: {
              packageId: found.id,
              name: found.name,
              tableTypeId: found.terms.tableTypeId,
            },
          }),
        ]);

        yield* WideEvent.annotate({ event_id: envelope.id });
        yield* Effect.logInfo("Package archived");

        return found.id;
      })
    );
  },
  Effect.scoped
);

/** Any refusal a Package call can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | PackageRejected;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof PackageRejected;

/**
 * What a Package call answers across the VenueObject's RPC boundary: its
 * value, or why it was refused. `to` runs inside the VenueObject, where any
 * other failure is a bug or an outage and dies. `from` runs in the Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    PackageRejected,
  ]);

  const encode = Schema.encodeEffect(schema);
  const decode = Schema.decodeEffect(schema);

  return {
    to: <E, R>(effect: Effect.Effect<A, Refusal | E, R>) =>
      requireVenue().pipe(
        Effect.andThen(effect),
        Effect.map((done) => ({ _tag: "Done" as const, value: done })),
        Effect.catchIf(
          (failure): failure is Refusal => isRefusal(failure),
          Effect.succeed
        ),
        Effect.flatMap(encode),
        Effect.orDie
      ),
    from: (encoded: typeof schema.Encoded) =>
      decode(encoded).pipe(
        Effect.orDie,
        Effect.flatMap((decoded) =>
          decoded._tag === "Done"
            ? Effect.succeed(decoded.value)
            : Effect.fail(decoded)
        )
      ),
  };
};

export const PackagesOutcome = outcomeOf(VenuePackages);

export const SavedPackageOutcome = outcomeOf(Package);

export const ArchivedPackageOutcome = outcomeOf(PackageId);
