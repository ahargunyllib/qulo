import {
  Package,
  PackageId,
  PackageInput,
  PackageOvertime,
  TableType,
  VenueId,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi, HttpApiSchema } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { TableTypeNotFound } from "./tables.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/** The Venue has no active Package with this id. It may be archived. */
export class PackageNotFound extends Schema.TaggedError<PackageNotFound>()(
  "PackageNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/**
 * Another active Package of the same Table type already has this name,
 * compared without case.
 */
export class PackageNameTaken extends Schema.TaggedError<PackageNameTaken>()(
  "PackageNameTaken",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The active Packages, and the active Table types they can belong to, oldest
 * first. `packageOvertime` is the Venue setting that says whether a Package's
 * hourly rate prices the time after it.
 */
export const VenuePackages = Schema.Struct({
  tableTypes: Schema.Array(TableType),
  packages: Schema.Array(Package),
  packageOvertime: PackageOvertime,
});

export type VenuePackages = typeof VenuePackages.Type;

/** For a Member with `manage-rates`: a Venue's Packages. */
export class PackagesApiGroup extends HttpApiGroup.make("packages")
  .add(
    // The active Packages and Table types.
    HttpApiEndpoint.get("list", "/:venueId/packages", {
      params: { venueId: VenueId },
      success: VenuePackages,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Adds a Package to an active Table type.
    HttpApiEndpoint.post("addPackage", "/:venueId/packages", {
      params: { venueId: VenueId },
      payload: PackageInput,
      success: Package,
      error: [VenueNotFound, NotAllowed, TableTypeNotFound, PackageNameTaken],
    })
  )
  .add(
    // Edits a Package. Sessions that already started keep their terms.
    HttpApiEndpoint.put("editPackage", "/:venueId/packages/:packageId", {
      params: { venueId: VenueId, packageId: PackageId },
      payload: PackageInput,
      success: Package,
      error: [
        VenueNotFound,
        NotAllowed,
        PackageNotFound,
        TableTypeNotFound,
        PackageNameTaken,
      ],
    })
  )
  .add(
    // Archives a Package, so new Sessions can't start with it.
    HttpApiEndpoint.post(
      "archivePackage",
      "/:venueId/packages/:packageId/archive",
      {
        params: { venueId: VenueId, packageId: PackageId },
        success: HttpApiSchema.NoContent,
        error: [VenueNotFound, NotAllowed, PackageNotFound],
      }
    )
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
