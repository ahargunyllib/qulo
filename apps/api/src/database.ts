import * as Cloudflare from "@alchemy.run/cloudflare";

/** Shared data: users, auth sessions, memberships, venues, receipts and read models. */
export const Database = Cloudflare.D1.Database("Database", {
  name: "qulo",
  primaryLocationHint: "apac",
  // Append-only once merged (docs/engineering/releases.md).
  migrations: "./migrations",
});
