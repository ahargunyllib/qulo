import { HttpApi } from "effect/http-api";

import { AuthApiGroup } from "./auth.ts";
import { SystemApiGroup } from "./system.ts";

export * from "./auth.ts";

export * from "./system.ts";

export class Api extends HttpApi.make("Api")
  .add(SystemApiGroup)
  .add(AuthApiGroup) {}
