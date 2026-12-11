import { HttpApi } from "effect/http-api";

import { AccountApiGroup } from "./account.ts";
import { AuthApiGroup } from "./auth.ts";
import { InvitesApiGroup } from "./invites.ts";
import { SystemApiGroup } from "./system.ts";
import { VenuesApiGroup } from "./venues.ts";

export * from "./account.ts";

export * from "./auth.ts";

export * from "./invites.ts";

export * from "./system.ts";

export * from "./venues.ts";

export class Api extends HttpApi.make("Api")
  .add(SystemApiGroup)
  .add(AuthApiGroup)
  .add(VenuesApiGroup)
  .add(InvitesApiGroup)
  .add(AccountApiGroup) {}
