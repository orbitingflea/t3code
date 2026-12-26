import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as CodexInstallation from "../../provider/CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../../provider/CodexManagedTokenBroker.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "../../provider/Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "../../provider/Drivers/CodexDriver.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderHostLive from "../../provider/ProviderHostLive.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import { makeProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "../../provider/ProviderOrchestrationAdapterInfrastructure.ts";
import * as ResetCreditCoordinator from "../../provider/resetCreditCoordinator.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { LAUNCH_HOOK_ENV } from "./launchHook.ts";

const layerTest = ProviderOrchestrationAdapterInfrastructure.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provideMerge(PortScanner.layerTest),
  Layer.provideMerge(ProviderHostLive.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "launch-hook-reset-credit-test" }).pipe(
      Layer.provideMerge(
        Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
          endpoint: Effect.succeed("unused-private-pipe"),
        }),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provideMerge(
        Layer.mock(CodexInstallation.CodexInstallation)({
          managedDirectory: "unused-managed-installation",
        }),
      ),
      Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
      Layer.provideMerge(Layer.mock(SecretResolver.SecretResolver)({})),
      Layer.provideMerge(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(
            EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
          ),
        }),
      ),
      Layer.provideMerge(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}))),
          ),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(ProviderLatestVersions.ProviderLatestVersions, {
          cached: () => Effect.succeed(null),
          lastKnown: () => Effect.succeed(null),
          invalidate: () => Effect.void,
          invalidateAll: Effect.void,
        }),
      ),
      Layer.provideMerge(McpProviderSessions.layer),
      Layer.provideMerge(ProviderInstallationGate.layer),
      Layer.provideMerge(ModelManifest.layerTest),
      Layer.provideMerge(ResetCreditCoordinator.layerTest),
      // The suite's own environment may name a launch hook.
      Layer.provideMerge(Layer.succeed(HostProcess.Environment, {})),
    ),
  ),
);

const drivers: ReadonlyArray<AnyProviderDriver<ClaudeDriverEnv | CodexDriverEnv>> = [
  ClaudeDriver,
  CodexDriver,
];

describe("reset credits under the launch hook", () => {
  it.effect(
    "uses HostProcess.Environment (ignoring per-instance overrides) to disable direct redemption when T3CODE_LAUNCH_HOOK is set (#916)",
    () =>
      Effect.gen(function* () {
        const perInstanceHooked = [
          { name: LAUNCH_HOOK_ENV, value: "launch-hook", sensitive: false },
        ];
        const perInstanceCleared = [{ name: LAUNCH_HOOK_ENV, value: "", sensitive: false }];

        const makeEntries = (environment: typeof perInstanceHooked) =>
          [ClaudeDriver, CodexDriver].map((driver) => ({
            instanceId: ProviderInstanceId.make(`${driver.driverKind}_inst`),
            entry: {
              driver: driver.driverKind,
              enabled: false,
              environment,
              config: { ...driver.defaultConfig(), enabled: false },
            },
          }));

        // Host unset, per-instance sets hook -> direct redemption stays enabled (matches ProviderSessionManager).
        const hostOffEntries = makeEntries(perInstanceHooked);
        const hostOff = yield* makeProviderInstanceRegistry({
          drivers,
          configMap: Object.fromEntries(
            hostOffEntries.map(({ instanceId, entry }) => [instanceId, entry]),
          ),
        }).pipe(Effect.provideService(HostProcess.Environment, {}));
        for (const { instanceId } of hostOffEntries) {
          const instance = yield* hostOff.registry.getInstance(instanceId);
          expect(instance).toBeDefined();
          expect(instance?.consumeResetCredit === undefined, `${instanceId}:hostOff`).toBe(false);
        }

        // Host set, per-instance clears hook -> direct redemption stays disabled (matches ProviderSessionManager).
        const hostOnEntries = makeEntries(perInstanceCleared);
        const hostOn = yield* makeProviderInstanceRegistry({
          drivers,
          configMap: Object.fromEntries(
            hostOnEntries.map(({ instanceId, entry }) => [instanceId, entry]),
          ),
        }).pipe(
          Effect.provideService(HostProcess.Environment, { [LAUNCH_HOOK_ENV]: "launch-hook" }),
        );
        for (const { instanceId } of hostOnEntries) {
          const instance = yield* hostOn.registry.getInstance(instanceId);
          expect(instance).toBeDefined();
          expect(instance?.consumeResetCredit === undefined, `${instanceId}:hostOn`).toBe(true);
        }
      }).pipe(Effect.provide(layerTest)),
  );
});
