import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthRelayConfigureScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as OpenInClientAppHttp from "./http.ts";

const PAGE_ORIGIN = "https://t3.example.com";
const FROM_PAGE = { origin: PAGE_ORIGIN, "sec-fetch-site": "same-origin" };

const layerServices = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-open-in-app-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const start = Effect.fn("OpenInClientAppHttpTest.start")(function* () {
  const services = yield* Layer.build(layerServices);
  const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        OpenInClientAppHttp.layer.pipe(Layer.provideMerge(Layer.succeedContext(services))),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );
  const signIn = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
    auth.issueSession({ scopes }).pipe(Effect.map(({ token }) => `Bearer ${token}`));
  const post = (app: string, headers: Record<string, string>) =>
    Effect.promise(() =>
      handler(
        new Request(`${PAGE_ORIGIN}/api/open-in-app/${app}`, { method: "POST", headers }),
        services,
      ),
    );
  return { auth, signIn, post };
});

// The web handler runs on its own runtime, so sessions need wall-clock time.
it.live("redirects the form post into each app with a fresh pairing link", () =>
  Effect.gen(function* () {
    const { auth, signIn, post } = yield* start();
    const authorization = yield* signIn([
      AuthOrchestrationReadScope,
      AuthAccessWriteScope,
      AuthRelayConfigureScope,
    ]);
    const codes = new Set<string>();
    for (const [app, link] of [
      ["android-mobile", "t3code-preview://connections/new"],
      ["android-nitro", "t3nitro://connections/new"],
      ["desktop", "t3code://pair"],
    ] as const) {
      const response = yield* post(app, { ...FROM_PAGE, authorization });
      expect(response.status).toBe(303);
      const location = response.headers.get("location") ?? "";
      expect(location.split("?", 1)[0]).toBe(link);
      const pairingUrl = [...new URL(location).searchParams.values()][0] ?? "";
      const target = resolveRemotePairingTarget({ pairingUrl });
      expect(target.httpBaseUrl).toBe(`${PAGE_ORIGIN}/`);
      codes.add(target.credential);
    }
    expect(codes.size).toBe(3);

    const links = yield* auth.listPairingLinks();
    expect(links.map((link) => link.label).toSorted()).toEqual([
      "Desktop app",
      "T3 Code Preview",
      "T3 Nitro",
    ]);
    expect(links[0]?.scopes).toContain(AuthOrchestrationReadScope);
    expect(links[0]?.scopes).not.toContain(AuthRelayConfigureScope);
  }).pipe(Effect.scoped),
);

it.live("creates no credential for another site, or a session that cannot share access", () =>
  Effect.gen(function* () {
    const { auth, signIn, post } = yield* start();
    const authorization = yield* signIn([AuthOrchestrationReadScope, AuthAccessWriteScope]);
    const reader = yield* signIn([AuthOrchestrationReadScope]);
    for (const [status, headers] of [
      [403, { authorization }],
      [403, { authorization, origin: "null" }],
      [403, { authorization, origin: "https://evil.example", "sec-fetch-site": "cross-site" }],
      [403, { ...FROM_PAGE, authorization: reader }],
      [401, FROM_PAGE],
    ] as const) {
      expect((yield* post("android-nitro", headers)).status).toBe(status);
    }
    expect(yield* auth.listPairingLinks()).toEqual([]);
  }).pipe(Effect.scoped),
);
