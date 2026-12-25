import { AuthAccessWriteScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { buildPairingAppLink, setPairingTokenOnUrl } from "@t3tools/shared/remote";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

const mobileLink = (scheme: string) => (pairingUrl: string) =>
  `${scheme}://connections/new?${new URLSearchParams([["pairingUrl", pairingUrl]])}`;

const CLIENT_APPS = new Map([
  ["desktop", { label: "Desktop app", link: buildPairingAppLink }],
  ["android-nitro", { label: "T3 Nitro", link: mobileLink("t3nitro") }],
  ["android-mobile", { label: "T3 Code Preview", link: mobileLink("t3code-preview") }],
]);

const failure = (status: number) =>
  HttpServerResponse.text("Could not open the app. Go back and try again.", {
    status,
    headers: NO_STORE_HEADERS,
  });

/**
 * Browsers open an app only while the tap that asked for it still counts, and a tap expires while
 * a script waits for a request. A form post answered with a redirect keeps the tap.
 */
export const layer = HttpRouter.add(
  "POST",
  "/api/open-in-app/:app",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const config = yield* ServerConfig.ServerConfig;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const app = CLIENT_APPS.get((yield* HttpRouter.params).app ?? "");
    if (app === undefined) return failure(404);

    // Checked here too: a server without sign-in skips the session's own origin check.
    const origin = request.headers.origin;
    if (
      origin === undefined ||
      !URL.canParse(origin) ||
      !EnvironmentAuth.isBrowserOriginAllowed(
        request,
        new Set(config.devUrl ? [config.devUrl.origin] : []),
      )
    ) {
      return failure(403);
    }

    const session = yield* serverAuth.authenticateHttpRequest(request);
    const scopes = AuthStandardClientScopes.filter((scope) => session.scopes.includes(scope));
    if (!session.scopes.includes(AuthAccessWriteScope) || scopes.length === 0) return failure(403);

    const { credential } = yield* serverAuth.issuePairingCredential(
      { label: app.label, scopes },
      undefined,
      session.sessionId,
    );
    const pairingUrl = setPairingTokenOnUrl(new URL("/pair", origin), credential).toString();
    return HttpServerResponse.redirect(app.link(pairingUrl), {
      status: 303,
      headers: NO_STORE_HEADERS,
    });
  }).pipe(
    Effect.tapError((cause) => Effect.logWarning("Could not open a client app", { cause })),
    Effect.catch((error) =>
      Effect.succeed(
        failure(
          EnvironmentAuth.isServerAuthCredentialError(error)
            ? 401
            : error._tag === "ManagedPolicyRefusedError"
              ? 403
              : 500,
        ),
      ),
    ),
    Effect.withSpan("ForkOpenInClientApp.open"),
  ),
);
