import { Config, Layer } from "effect";

import * as AuthSessions from "./auth-sessions.ts";
import * as GoogleSignIn from "./google-sign-in.ts";
import * as Handler from "./http/handler.ts";
import * as RequireAuth from "./http/require-auth.ts";
import * as MagicLinks from "./magic-links.ts";
import * as Store from "./store.ts";

/** Read when the Worker deploys, from the environment (see docs/engineering/releases.md). */
export const config = Config.all({
  magicLinks: MagicLinks.config,
  google: GoogleSignIn.config,
});

/**
 * Sign-in: the auth endpoints and the `RequireAuth` middleware. Needs the
 * Mailer, a SQL client on D1, an HTTP client, SecureRandom and Digest.
 */
export const layer = (options: Config.Success<typeof config>) =>
  Handler.layer.pipe(
    Layer.provideMerge(RequireAuth.layer),
    Layer.provide(MagicLinks.layer(options.magicLinks)),
    Layer.provide(
      GoogleSignIn.layer({
        client: options.google,
        appUrl: options.magicLinks.appUrl,
      })
    ),
    Layer.provideMerge(AuthSessions.layer),
    Layer.provide(Store.layer)
  );
