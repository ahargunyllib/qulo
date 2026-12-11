import { HttpApi } from "effect/http-api";

import { SystemApiGroup } from "./system.ts";

export * from "./system.ts";

export class Api extends HttpApi.make("Api").add(SystemApiGroup) {}
