import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type {
  ServerSettings as ServerSettingsContract,
  UsageLimitSourceConfig,
} from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../../provider/AntigravityInstallation.ts";
import { resolveAntigravityInstanceDirectories } from "../../provider/antigravityAuthSupport.ts";
import { AntigravityDriver } from "../../provider/Drivers/AntigravityDriver.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import { resolveProviderCompatibility } from "../../provider/providerCompatibility.ts";
import * as ProviderHostLive from "../../provider/ProviderHostLive.ts";
import { mergeProviderSnapshot } from "../../provider/ProviderRegistry.ts";

const noManagedRuntime: ProviderInstallState = {
  driver: ProviderDriverKind.make("antigravity"),
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

const drainLocalUsageProbe = Effect.gen(function* () {
  yield* Effect.yieldNow;
  yield* TestClock.adjust("31 seconds");
  yield* Effect.yieldNow;
});

const MATCHING_CLIPROXY_SOURCES: Readonly<Record<UsageLimitSourceId, UsageLimitSourceConfig>> = {
  [UsageLimitSourceId.make("snapshot-hub")]: {
    kind: "cliproxy",
    url: "http://snapshot.test:8317",
    managementKey: "management-secret",
    enabled: true,
  },
};

const makeDriverHarness = Effect.fn("makeAntigravityDriverUsageHubHarness")(function* (options: {
  readonly hostHubUrlsEnv?: string;
  readonly instanceHubUrlsEnv?: string;
  readonly usageLimitSources?: Readonly<Record<UsageLimitSourceId, UsageLimitSourceConfig>>;
  readonly withOAuthToken?: boolean;
  readonly withUsageHomeToken?: boolean;
  readonly withLogoutAgent?: boolean;
  readonly usageAccess?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const baseHost = yield* ProviderHost.ProviderHost;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcess.ExecutablePath;
  const currentHostEnv = yield* HostProcess.Environment;
  const initialSettings = yield* baseHost.settings.get;
  const settingsRef = yield* Ref.make<ServerSettingsContract>({
    ...initialSettings,
    usageLimitSources: { ...options.usageLimitSources },
  });
  const settingsPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<ServerSettingsContract>(),
    PubSub.shutdown,
  );
  const host: ProviderHost.ProviderHost["Service"] = {
    ...baseHost,
    settings: {
      get: Ref.get(settingsRef),
      withSnapshot: (use) => Ref.get(settingsRef).pipe(Effect.flatMap(use)),
      changes: Stream.fromPubSub(settingsPubSub),
      subscribe: PubSub.subscribe(settingsPubSub).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      ),
    },
  };
  const setUsageLimitSources = Effect.fn("setUsageLimitSources")(function* (
    next: Readonly<Record<UsageLimitSourceId, UsageLimitSourceConfig>>,
  ) {
    const updated = yield* Ref.updateAndGet(settingsRef, (current) => ({
      ...current,
      usageLimitSources: { ...next },
    }));
    yield* PubSub.publish(settingsPubSub, updated);
  });
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-usage-hub-" });
  const instanceId = ProviderInstanceId.make(path.basename(root));
  const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
  const usageTokenPath = path.join(
    directories.profile,
    "usage-home",
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );

  if (options.withOAuthToken) {
    const tokenPath = path.join(directories.profile, "antigravity-acp", "antigravity-oauth-token");
    yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
    yield* fs.writeFileString(tokenPath, "fixture-token");
  }
  if (options.withUsageHomeToken) {
    yield* fs.makeDirectory(path.dirname(usageTokenPath), { recursive: true });
    yield* fs.writeFileString(usageTokenPath, "copied-usage-token");
  }

  const executablePath = path.join(root, "agy");
  if (options.withLogoutAgent) {
    const agentScript = path.join(root, "mock-logout-agent.mjs");
    yield* fs.writeFileString(
      agentScript,
      [
        'import * as readline from "node:readline";',
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { auth: { logout: {} } }, agentInfo: { name: 'antigravity-acp', version: '1.5.23' } } }) + '\\n');",
        "  } else if (msg.method === 'logout') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');",
        "  }",
        "});",
        "",
      ].join("\n"),
    );
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        `exec '${nodePath.replaceAll("'", `'"'"'`)}' '${agentScript.replaceAll("'", `'"'"'`)}' "$@"`,
        "",
      ].join("\n"),
    );
    yield* fs.chmod(executablePath, 0o755);
  }

  const executable: AntigravityInstallation.AntigravityExecutable = {
    executablePath,
    source: "path",
    version: "1.5.23",
    managedVersionDirectory: null,
  };
  const installState = yield* SubscriptionRef.make(noManagedRuntime);
  let acquireCalls = 0;
  const spawns: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];

  const layerInstallation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: root,
    supported: true,
    latestVersion: Effect.succeed(null),
    latestVersionChanges: Stream.empty,
    fetchChannelVersion: Effect.succeed(null),
    state: SubscriptionRef.get(installState),
    changes: SubscriptionRef.changes(installState),
    start: Effect.succeed(noManagedRuntime),
    checkForUpdate: Effect.void,
    invalidateUpdateCheck: Effect.void,
    compatibility: (version) =>
      Effect.succeed(
        resolveProviderCompatibility(
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          ProviderDriverKind.make("antigravity"),
          version,
        ),
      ),
    resolve: () => Effect.succeed(executable),
    acquire: () =>
      Effect.sync(() => {
        acquireCalls += 1;
        return executable;
      }),
  });

  const observedSpawner = ChildProcessSpawner.make((command) => {
    if (command._tag === "StandardCommand") {
      spawns.push({ command: command.command, args: command.args.map(String) });
    }
    return spawner.spawn(command);
  });

  const hostEnv: NodeJS.ProcessEnv = { ...currentHostEnv };
  if (options.hostHubUrlsEnv === undefined) {
    delete hostEnv.T3CODE_HUB_ANTIGRAVITY_USAGE_URLS;
  } else {
    hostEnv.T3CODE_HUB_ANTIGRAVITY_USAGE_URLS = options.hostHubUrlsEnv;
  }

  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Antigravity",
    enabled: true,
    usageAccess: Effect.succeed(options.usageAccess ?? true),
    config: AntigravityDriver.defaultConfig(),
    environment:
      options.instanceHubUrlsEnv === undefined
        ? []
        : [
            {
              name: "T3CODE_HUB_ANTIGRAVITY_USAGE_URLS",
              value: options.instanceHubUrlsEnv,
              sensitive: false,
            },
          ],
  }).pipe(
    Effect.provide(layerInstallation),
    Effect.provideService(ProviderHost.ProviderHost, host),
    Effect.provideService(HostProcess.Environment, hostEnv),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
  );

  return {
    instance,
    usageTokenPath,
    setUsageLimitSources,
    acquireCalls: () => acquireCalls,
    spawns,
  };
});

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-antigravity-usage-hub-config-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
  Layer.provideMerge(McpProviderSessions.layer),
);

const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

it.layer(layerTest)("AntigravityDriver usage hub gating", (it) => {
  it.effect(
    "omits local usageLimits and skips probing when an allow-listed Antigravity usage hub is configured",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDriverHarness({
          hostHubUrlsEnv: "http://snapshot.test:8317",
          usageLimitSources: MATCHING_CLIPROXY_SOURCES,
        });

        yield* harness.instance.snapshot.refresh;
        yield* drainLocalUsageProbe;
        yield* harness.instance.snapshot.refresh;

        expect((yield* harness.instance.snapshot.getSnapshot).usageLimits).toBeUndefined();
        expect(harness.acquireCalls()).toBe(0);
        expect(harness.spawns).toEqual([]);
      }),
  );

  it.effect(
    "skips spawning local agy usage even when a profile token exists if a usage hub is configured",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDriverHarness({
          hostHubUrlsEnv: "http://snapshot.test:8317/management.html",
          usageLimitSources: MATCHING_CLIPROXY_SOURCES,
          withOAuthToken: true,
        });

        yield* harness.instance.snapshot.refresh;
        yield* drainLocalUsageProbe;
        yield* harness.instance.snapshot.refresh;

        expect((yield* harness.instance.snapshot.getSnapshot).usageLimits).toBeUndefined();
        expect(harness.acquireCalls()).toBe(0);
        expect(harness.spawns).toEqual([]);
      }),
  );

  it.effect(
    "skips local probing when a matching CLIProxy source uses a secret reference managementKey",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDriverHarness({
          hostHubUrlsEnv: "http://snapshot.test:8317",
          usageLimitSources: {
            [UsageLimitSourceId.make("secret-hub")]: {
              kind: "cliproxy",
              url: "http://snapshot.test:8317/management.html",
              managementKey: {
                provider: SecretProviderId.make("vault"),
                reference: "cliproxy/key",
              },
              enabled: true,
            },
          },
        });

        yield* harness.instance.snapshot.refresh;
        yield* drainLocalUsageProbe;
        yield* harness.instance.snapshot.refresh;

        expect((yield* harness.instance.snapshot.getSnapshot).usageLimits).toBeUndefined();
        expect(harness.acquireCalls()).toBe(0);
        expect(harness.spawns).toEqual([]);
      }),
  );

  it.effect(
    "drops the saved address without asking for access while a CLIProxy source supplies the limits",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDriverHarness({
          hostHubUrlsEnv: "http://snapshot.test:8317",
          usageLimitSources: MATCHING_CLIPROXY_SOURCES,
          usageAccess: false,
        });
        const { snapshot } = harness.instance;

        yield* snapshot.refresh;
        const nextDenied = yield* snapshot.streamChanges.pipe(
          Stream.filter((next) => "email" in next.auth),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* snapshot.refreshUsage!({ fresh: true });
        const denied = Option.getOrThrow(yield* Fiber.join(nextDenied));
        expect(denied.usageLimits).toBeUndefined();
        const saved = {
          ...denied,
          auth: { status: "authenticated", type: "oauth-personal", email: "user@example.com" },
        } as const;
        expect(mergeProviderSnapshot(saved, denied).auth).toMatchObject({
          status: "authenticated",
          email: undefined,
        });

        yield* harness.setUsageLimitSources({});
        yield* snapshot.refreshUsage!({ fresh: true });
        expect((yield* snapshot.getSnapshot).usageLimits?.needsUsageAccess).toBe(true);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "removes copied usage-home OAuth token on sign-out even when a usage hub is allow-listed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const harness = yield* makeDriverHarness({
          hostHubUrlsEnv: "http://snapshot.test:8317",
          usageLimitSources: MATCHING_CLIPROXY_SOURCES,
          withUsageHomeToken: true,
          withLogoutAgent: true,
        });

        expect(yield* fs.exists(harness.usageTokenPath)).toBe(true);
        yield* harness.instance.auth!.logout(Effect.void);
        expect(yield* fs.exists(harness.usageTokenPath)).toBe(false);
      }),
  );

  it.effect.each([
    { name: "no usage sources configured", usageLimitSources: {} },
    {
      name: "only a disabled CLIProxy source",
      usageLimitSources: {
        [UsageLimitSourceId.make("disabled-hub")]: {
          kind: "cliproxy" as const,
          url: "http://snapshot.test:8317",
          managementKey: "management-secret",
          enabled: false,
        },
      },
    },
    {
      name: "only an HTTP usage source",
      usageLimitSources: {
        [UsageLimitSourceId.make("http-source")]: {
          kind: "http" as const,
          url: "http://snapshot.test:8317",
          managementKey: "management-secret",
          enabled: true,
        },
      },
    },
    {
      name: "an unmatched CLIProxy hub URL",
      usageLimitSources: {
        [UsageLimitSourceId.make("other-hub")]: {
          kind: "cliproxy" as const,
          url: "http://other.test:8317",
          managementKey: "management-secret",
          enabled: true,
        },
      },
    },
    {
      name: "a CLIProxy source with an empty managementKey",
      usageLimitSources: {
        [UsageLimitSourceId.make("unauthenticated-hub")]: {
          kind: "cliproxy" as const,
          url: "http://snapshot.test:8317",
          managementKey: "",
          enabled: true,
        },
      },
    },
  ])("runs the local usage probe when allow-listed env has $name", ({ usageLimitSources }) =>
    Effect.gen(function* () {
      const harness = yield* makeDriverHarness({
        hostHubUrlsEnv: "http://snapshot.test:8317",
        usageLimitSources,
        withOAuthToken: true,
      });
      const nextWithLimits = yield* Stream.toPull(
        harness.instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.usageLimits !== undefined),
        ),
      );

      yield* harness.instance.snapshot.refresh;
      const published = (yield* nextWithLimits)[0];

      expect(published?.usageLimits?.windows).toEqual([]);
      expect(published?.usageLimits?.unavailable?.reason).toBe("probeFailed");
    }),
  );

  it.effect(
    "toggles local usage probing dynamically as matching CLIProxy hub settings change",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDriverHarness({
          hostHubUrlsEnv: "http://snapshot.test:8317",
          usageLimitSources: {},
          withOAuthToken: true,
        });
        const nextWithLimits = yield* Stream.toPull(
          harness.instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.usageLimits !== undefined),
          ),
        );

        yield* harness.instance.snapshot.refresh;
        const initial = (yield* nextWithLimits)[0];
        expect(initial?.usageLimits?.unavailable?.reason).toBe("probeFailed");

        const nextWithoutLimits = yield* Stream.toPull(
          harness.instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.usageLimits === undefined),
          ),
        );
        yield* harness.setUsageLimitSources(MATCHING_CLIPROXY_SOURCES);
        const cleared = (yield* nextWithoutLimits)[0];
        expect(cleared?.usageLimits).toBeUndefined();

        const nextRestoredLimits = yield* Stream.toPull(
          harness.instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.usageLimits !== undefined),
          ),
        );
        yield* harness.setUsageLimitSources({});
        const restored = (yield* nextRestoredLimits)[0];
        expect(restored?.usageLimits?.unavailable?.reason).toBe("probeFailed");
      }),
  );

  it.effect(
    "ignores T3CODE_HUB_ANTIGRAVITY_USAGE_URLS set only in provider instance environment",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDriverHarness({
          instanceHubUrlsEnv: "http://snapshot.test:8317",
          usageLimitSources: MATCHING_CLIPROXY_SOURCES,
          withOAuthToken: true,
        });
        const nextWithLimits = yield* Stream.toPull(
          harness.instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.usageLimits !== undefined),
          ),
        );

        yield* harness.instance.snapshot.refresh;
        const published = (yield* nextWithLimits)[0];

        expect(published?.usageLimits?.windows).toEqual([]);
        expect(published?.usageLimits?.unavailable?.reason).toBe("probeFailed");
      }),
  );

  it.effect.each([
    { name: "empty", hostHubUrlsEnv: "" },
    { name: "invalid", hostHubUrlsEnv: "not-a-url" },
  ])(
    "runs the upstream local usage probe when T3CODE_HUB_ANTIGRAVITY_USAGE_URLS is $name",
    ({ hostHubUrlsEnv }) =>
      Effect.gen(function* () {
        const harness = yield* makeDriverHarness({ hostHubUrlsEnv, withOAuthToken: true });
        const nextWithLimits = yield* Stream.toPull(
          harness.instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.usageLimits !== undefined),
          ),
        );

        yield* harness.instance.snapshot.refresh;
        const published = (yield* nextWithLimits)[0];

        expect(published?.usageLimits?.windows).toEqual([]);
        expect(published?.usageLimits?.unavailable?.reason).toBe("probeFailed");
      }),
  );
});
