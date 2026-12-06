import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { onTestFinished, vi } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const TEST_SERVER_PORT = 13_773;

const layerEnvironmentAuth = () =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(
      Layer.effect(
        ServerConfig.ServerConfig,
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          return {
            ...config,
            port: TEST_SERVER_PORT,
          } satisfies ServerConfig.ServerConfig["Service"];
        }),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-unsafe-auth-test-" })),
      ),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer))("unsafeNoAuth", (it) => {
  it.effect("authenticates requests without credentials and never ends that session", () => {
    vi.stubEnv("T3CODE_UNSAFE_NO_AUTH", "1");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    return Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const request = { cookies: {}, headers: {} };
      const session = yield* serverAuth.authenticateHttpRequest(request as never);
      const ticket = yield* serverAuth.issueWebSocketTicket(session);
      const websocketSession = yield* serverAuth.authenticateWebSocketUpgrade(
        {
          ...request,
          url: `/?wsTicket=${encodeURIComponent(Redacted.value(ticket.ticket))}`,
        } as never,
        "rpc",
      );

      expect(session.subject).toBe("unsafe-no-auth");
      expect(session.scopes).toEqual(AuthStandardClientScopes);
      expect(websocketSession).toEqual(session);

      const unsafeInvalidated = yield* Deferred.make<void>();
      yield* sessions
        .awaitInvalidation(session.sessionId)
        .pipe(
          Effect.exit,
          Effect.andThen(Deferred.succeed(unsafeInvalidated, undefined)),
          Effect.forkScoped({ startImmediately: true }),
        );
      const control = yield* sessions.issue({ subject: "control" });
      yield* sessions.revoke(control.sessionId);
      yield* sessions.awaitInvalidation(control.sessionId);
      expect(yield* Deferred.isDone(unsafeInvalidated)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerEnvironmentAuth()));
  });
});
