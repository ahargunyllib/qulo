import { Api, RequireAuth, RequireOperator } from "@qulo/api";
import { Context, Layer } from "effect";
import { HttpApiClient, HttpApiMiddleware } from "effect/http-api";

// The browser sends the `qulo_auth` cookie with every same-origin request,
// so the client side of `RequireAuth` and `RequireOperator` adds nothing.
const RequireAuthClient = HttpApiMiddleware.layerClient(
  RequireAuth,
  ({ next, request }) => next(request)
);

const RequireOperatorClient = HttpApiMiddleware.layerClient(
  RequireOperator,
  ({ next, request }) => next(request)
);

/** The typed client for the Worker's `HttpApi`, on the page's own origin. */
export class ApiClient extends Context.Service<
  ApiClient,
  HttpApiClient.ForApi<typeof Api>
>()("web/api/ApiClient") {
  // Reads `location` when the Layer is built, so tests can import the module.
  static readonly layer = Layer.suspend(() =>
    Layer.effect(
      ApiClient,
      HttpApiClient.make(Api, { baseUrl: globalThis.location.origin })
    )
  ).pipe(Layer.provide([RequireAuthClient, RequireOperatorClient]));
}
