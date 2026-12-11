import { Schema, SchemaTransformation } from "effect";

import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import { divideHalfUp, Rupiah } from "./pricing/money.ts";
import { PackageTerms } from "./pricing/package.ts";
import { TableTypeId } from "./pricing/rate-rules.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

/** A prepaid amount of play time for a Table type, with a fixed price. */
export const PackageId = Schema.String.pipe(Schema.brand("PackageId"));

export type PackageId = typeof PackageId.Type;

/** A Package's name, such as "2 hours", as the start-Session picker shows it. */
export const PackageName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(40)
).pipe(Schema.brand("PackageName"));

export type PackageName = typeof PackageName.Type;

/** A Package's name as a person types it: trimmed on decode. */
export const PackageNameInput = Schema.String.pipe(
  Schema.decodeTo(PackageName, SchemaTransformation.trim())
);

/**
 * The most a Package's minutes, price and hourly rate can be when a Member
 * saves one: a whole day of play, and Rp100,000,000. They keep a typing
 * mistake out of the Bills, and keep every amount far inside a safe integer.
 */
export const packageLimits = { minutes: 24 * 60, rupiah: 100_000_000 };

/** A Package's prepaid play time as a Member saves it: 1 minute to 24 hours. */
export const PackageMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: packageLimits.minutes })
);

/** A Package's price or hourly rate as a Member saves it: Rp0 to Rp100,000,000. */
export const PackageRupiah = Rupiah.check(
  Schema.isLessThanOrEqualTo(packageLimits.rupiah)
);

/**
 * A Package as the Venue sells it: a name and the terms a Package session
 * copies when it starts. Editing or archiving a Package never changes a
 * Session that already copied them. Only an active one is listed.
 */
export class Package extends Schema.Class<Package>("Package")({
  id: PackageId,
  name: PackageName,
  terms: PackageTerms,
}) {}

/** What a Member sends to add or edit a Package. */
export const PackageInput = Schema.Struct({
  name: PackageNameInput,
  tableTypeId: TableTypeId,
  minutes: PackageMinutes,
  price: PackageRupiah,
  /** The rate for time after the Package, when the Venue prices it so. */
  hourlyRate: PackageRupiah,
});

export type PackageInput = typeof PackageInput.Type;

/** The terms a Package input sets, as a Package session copies them. */
export const termsOf = (input: PackageInput): PackageTerms => ({
  tableTypeId: input.tableTypeId,
  minutes: input.minutes,
  price: input.price,
  hourlyRate: input.hourlyRate,
});

/** Whether two Packages' terms are the same, so an edit changes nothing. */
export const sameTerms = (a: PackageTerms, b: PackageTerms) =>
  a.tableTypeId === b.tableTypeId &&
  a.minutes === b.minutes &&
  a.price === b.price &&
  a.hourlyRate === b.hourlyRate;

/**
 * A Package's price per hour, such as Rp25,000 for "2 hours for Rp50,000",
 * rounded half up. The Packages page suggests it as the hourly rate after
 * the Package.
 */
export const pricePerHour = (terms: Pick<PackageTerms, "minutes" | "price">) =>
  divideHalfUp(terms.price * 60, terms.minutes);

/** How a Package's name is compared for uniqueness: trimmed, without case. */
const nameKey = (name: string) => name.trim().toLocaleLowerCase("en");

/**
 * Whether `name` is taken among `others` of the same Table type. Pass only
 * the active Packages besides the one being saved: an archived one's name is
 * free again, and another Table type may use the same name.
 */
export const packageNameTaken = (
  name: string,
  tableTypeId: TableTypeId,
  others: readonly Package[]
) =>
  others.some(
    (other) =>
      other.terms.tableTypeId === tableTypeId &&
      nameKey(other.name) === nameKey(name)
  );

/** The `can()` action for changing Rate rules, Special dates and Packages. */
export const manageRates: ActionOf<"ManageRates"> = { _tag: "ManageRates" };

/**
 * Whether a Membership may see the Rates and Packages pages, and set a new
 * Table type's rate. The web app uses it only to choose what to show. The
 * VenueObject checks again.
 */
export const canManageRates = (membership: Membership) =>
  can(actorOfMembership(membership), manageRates, { demo: false }).allowed;
