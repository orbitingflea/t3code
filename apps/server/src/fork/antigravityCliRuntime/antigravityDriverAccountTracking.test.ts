import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as AntigravityInstallation from "../../provider/AntigravityInstallation.ts";
import { resolveAntigravityInstanceDirectories } from "../../provider/antigravityAuthSupport.ts";
import { AntigravityDriver } from "../../provider/Drivers/AntigravityDriver.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import { resolveProviderCompatibility } from "../../provider/providerCompatibility.ts";
import * as ProviderHostLive from "../../provider/ProviderHostLive.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  ANTIGRAVITY_CLI_TOKEN_FILE,
  ANTIGRAVITY_CLI_UNIFIED_SESSION_MARKER,
  ANTIGRAVITY_CLI_UNIFIED_TOKEN_FILE,
} from "./antigravityCliRuntime.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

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

const makeHarness = Effect.fn("makeAntigravityAccountTrackingHarness")(function* (
  options: {
    readonly config?: Partial<AntigravitySettings>;
    readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcess.ExecutablePath;
  const baseEnv = yield* HostProcess.Environment;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-account-tracking-" });
  const instanceId = ProviderInstanceId.make(path.basename(root));
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
  const profileDirectory = directories.profile;
  const instancePath = `${path.join(root, "instance-bin")}:${baseEnv.PATH ?? ""}`;

  const directory = path.join(root, "runtime-one");
  const executablePath = path.join(directory, "agy");
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(
    executablePath,
    [
      "#!/bin/sh",
      `export T3_ACP_AGENT_VERSION=${shellQuote("1.5.12")}`,
      `exec ${shellQuote(nodePath)} ${shellQuote(mockAgentPath)} "$@"`,
      "",
    ].join("\n"),
  );
  yield* fs.chmod(executablePath, 0o755);

  const first: AntigravityInstallation.AntigravityExecutable = {
    executablePath,
    source: "managed",
    version: "runtime-one",
    managedVersionDirectory: directory,
  };
  const controls: { selected: AntigravityInstallation.AntigravityExecutable } = {
    selected: first,
  };
  const launches: Array<{ readonly agent: boolean; readonly args: ReadonlyArray<string> }> = [];

  const installState = yield* SubscriptionRef.make(noManagedRuntime);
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
    resolve: () => Effect.sync(() => controls.selected),
    acquire: () => Effect.sync(() => controls.selected),
  });

  const observedSpawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") {
        return yield* Effect.die("Unexpected process pipeline.");
      }
      const handle = yield* spawner.spawn(command);
      launches.push({ agent: command.command === executablePath, args: command.args.map(String) });
      return handle;
    }),
  );

  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Google test account",
    enabled: true,
    config: { ...AntigravityDriver.defaultConfig(), ...options.config },
    environment: [
      { name: "PATH", value: instancePath },
      { name: "T3_ACP_ANTIGRAVITY", value: "1" },
      { name: "GEMINI_HOME", value: "/must-not-be-used" },
      { name: "BROWSER", value: "must-not-run" },
      ...(options.environment ?? []),
    ].map((variable) => ({ ...variable, sensitive: false })),
  }).pipe(
    Effect.provide(layerInstallation),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
  );
  const refresh = instance.refreshModels;
  if (!refresh) return yield* Effect.die("Antigravity does not expose model refresh.");

  return {
    instance,
    refresh,
    profileDirectory,
    first,
    controls,
    launches,
  };
});

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-antigravity-account-tracking-config-",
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

it.layer(layerTest)("AntigravityDriver CLI account tracking", (it) => {
  it.effect.skipIf(windowsHost)(
    "tracks CLI browser-OAuth account changes from a pre-spawn baseline and ignores non-targets",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* baseFs.makeTempDirectoryScoped({ prefix: "t3-ag-cli-home-" });
        const tokenPath = path.join(
          fakeHome,
          ".gemini",
          "antigravity-cli",
          ANTIGRAVITY_CLI_TOKEN_FILE,
        );
        yield* baseFs.makeDirectory(path.dirname(tokenPath), { recursive: true });
        const writeCliToken = (refreshToken: string, email?: string) =>
          baseFs.writeFileString(
            tokenPath,
            JSON.stringify({
              token: { refresh_token: refreshToken, access_token: "access-1" },
              ...(email === undefined ? {} : { id_token_email: email }),
            }),
          );

        const tokenReads: Array<{ readonly file: string; readonly agentLaunches: number }> = [];
        let activeLaunches: ReadonlyArray<{ readonly agent: boolean }> = [];
        const spyFs: FileSystem.FileSystem = {
          ...baseFs,
          readFileString: (filePath, encoding) =>
            Effect.suspend(() => {
              if (
                filePath.endsWith(ANTIGRAVITY_CLI_TOKEN_FILE) ||
                filePath.endsWith("acp_token.json")
              ) {
                tokenReads.push({
                  file: path.basename(filePath),
                  agentLaunches: activeLaunches.filter((launch) => launch.agent).length,
                });
              }
              return baseFs.readFileString(filePath, encoding);
            }),
        };

        const runWithSpyFs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.provideService(FileSystem.FileSystem, spyFs));

        // 1. Reusable CLI oauth-personal session reads baseline strictly before spawn.
        yield* writeCliToken("refresh-a", "a@example.com");
        yield* runWithSpyFs(
          Effect.gen(function* () {
            const h = yield* makeHarness({
              environment: [{ name: "HOME", value: fakeHome }],
            });
            h.controls.selected = {
              ...h.first,
              source: "path",
              version: null,
              managedVersionDirectory: null,
            };
            activeLaunches = h.launches;
            const workspace = yield* baseFs.makeTempDirectoryScoped({ prefix: "t3-ag-cli-ws-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };

            // Disposable/helper runtimes perform zero token reads.
            yield* h.refresh();
            yield* h.instance.textGeneration
              .generateThreadTitle({
                cwd: workspace,
                message: "Name this thread",
                modelSelection,
              })
              .pipe(Effect.ignore);
            expect(tokenReads).toEqual([]);
            const launchesBeforeOpen = h.launches.filter((launch) => launch.agent).length;

            // Reusable conversation session captures baseline before spawning agy.
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId: ThreadId.make("thread-cli-account-personal"),
              providerSessionId: ProviderSessionId.make("provider-session-cli-personal"),
              modelSelection,
              runtimePolicy,
            });
            expect(tokenReads).toEqual([
              { file: ANTIGRAVITY_CLI_TOKEN_FILE, agentLaunches: launchesBeforeOpen },
            ]);
            expect(h.launches.filter((launch) => launch.agent).length).toBe(launchesBeforeOpen + 1);
            expect(session.accountChanged).toBeDefined();

            // Unchanged account -> false.
            expect(yield* session.accountChanged!).toBe(false);
            // Mixed clobber sharing key or email -> false.
            yield* writeCliToken("refresh-a", "b@example.com");
            expect(yield* session.accountChanged!).toBe(false);
            yield* writeCliToken("refresh-b", "a@example.com");
            expect(yield* session.accountChanged!).toBe(false);
            // Clean switch -> true.
            yield* writeCliToken("refresh-b", "b@example.com");
            expect(yield* session.accountChanged!).toBe(true);
            // Missing / unreadable token file -> false.
            yield* baseFs.remove(tokenPath, { force: true });
            expect(yield* session.accountChanged!).toBe(false);

            // Null baseline (missing file at spawn) -> false while missing, true once readable.
            const nullBaselineSession = yield* h.instance.orchestrationAdapter.openSession({
              threadId: ThreadId.make("thread-cli-account-null-baseline"),
              providerSessionId: ProviderSessionId.make("provider-session-cli-null-baseline"),
              modelSelection,
              runtimePolicy,
            });
            expect(yield* nullBaselineSession.accountChanged!).toBe(false);
            yield* writeCliToken("refresh-c", "c@example.com");
            expect(yield* nullBaselineSession.accountChanged!).toBe(true);
          }).pipe(Effect.scoped),
        );

        // 2. Reusable CLI oauth-business session also tracks account changes.
        yield* writeCliToken("refresh-biz-a", "biz-a@example.com");
        yield* runWithSpyFs(
          Effect.gen(function* () {
            const h = yield* makeHarness({
              config: {
                authMethod: "oauth-business",
                gcpProject: "test-project",
                gcpLocation: "us-central1",
              },
              environment: [{ name: "HOME", value: fakeHome }],
            });
            h.controls.selected = {
              ...h.first,
              source: "path",
              version: null,
              managedVersionDirectory: null,
            };
            activeLaunches = h.launches;
            const workspace = yield* baseFs.makeTempDirectoryScoped({ prefix: "t3-ag-biz-ws-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId: ThreadId.make("thread-cli-account-business"),
              providerSessionId: ProviderSessionId.make("provider-session-cli-business"),
              modelSelection: {
                instanceId: h.instance.instanceId,
                model: ANTIGRAVITY_DEFAULT_MODEL,
              },
              runtimePolicy,
            });
            expect(yield* session.accountChanged!).toBe(false);
            yield* writeCliToken("refresh-biz-b", "biz-b@example.com");
            expect(yield* session.accountChanged!).toBe(true);
          }).pipe(Effect.scoped),
        );

        // 3. Managed runtime performs zero token reads and always reports accountChanged === false.
        tokenReads.length = 0;
        yield* writeCliToken("refresh-managed-a", "a@example.com");
        yield* runWithSpyFs(
          Effect.gen(function* () {
            const h = yield* makeHarness({
              environment: [{ name: "HOME", value: fakeHome }],
            });
            activeLaunches = h.launches;
            const managedTokenPath = path.join(
              h.profileDirectory,
              "antigravity-acp",
              "acp_token.json",
            );
            yield* baseFs.makeDirectory(path.dirname(managedTokenPath), { recursive: true });
            yield* baseFs.writeFileString(
              managedTokenPath,
              JSON.stringify({ refresh_token: "managed-a" }),
            );
            const workspace = yield* baseFs.makeTempDirectoryScoped({ prefix: "t3-ag-mgr-ws-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId: ThreadId.make("thread-managed-no-account-check"),
              providerSessionId: ProviderSessionId.make("provider-session-managed-no-check"),
              modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
              runtimePolicy,
            });
            yield* baseFs.writeFileString(
              managedTokenPath,
              JSON.stringify({ refresh_token: "managed-b" }),
            );
            yield* writeCliToken("refresh-managed-b", "b@example.com");
            expect(yield* session.accountChanged!).toBe(false);
            expect(tokenReads).toEqual([]);
          }).pipe(Effect.scoped),
        );

        // 4. Non-browser CLI auth (gemini-api-key) performs zero token reads and returns false.
        tokenReads.length = 0;
        yield* writeCliToken("refresh-key-a", "a@example.com");
        yield* runWithSpyFs(
          Effect.gen(function* () {
            const h = yield* makeHarness({
              config: { authMethod: "gemini-api-key", apiKey: "test-api-key" },
              environment: [{ name: "HOME", value: fakeHome }],
            });
            h.controls.selected = {
              ...h.first,
              source: "path",
              version: null,
              managedVersionDirectory: null,
            };
            activeLaunches = h.launches;
            const workspace = yield* baseFs.makeTempDirectoryScoped({ prefix: "t3-ag-apikey-ws-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId: ThreadId.make("thread-cli-apikey-no-account-check"),
              providerSessionId: ProviderSessionId.make("provider-session-cli-apikey-no-check"),
              modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
              runtimePolicy,
            });
            yield* writeCliToken("refresh-key-b", "b@example.com");
            expect(yield* session.accountChanged!).toBe(false);
            expect(tokenReads).toEqual([]);
          }).pipe(Effect.scoped),
        );
      }),
  );

  it.effect.skipIf(windowsHost)("launches a user's own agy without managed profile flags", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const h = yield* makeHarness();
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-user-agy-" });
      const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };

      const managedThreadId = ThreadId.make("thread-antigravity-managed-agy");
      const managedSession = yield* h.instance.orchestrationAdapter.openSession({
        threadId: managedThreadId,
        providerSessionId: ProviderSessionId.make("provider-session-managed-agy"),
        modelSelection,
        runtimePolicy,
      });
      yield* managedSession.ensureThread({
        threadId: managedThreadId,
        modelSelection,
        runtimePolicy,
      });
      const acpLogFilePattern = /[/\\]antigravity-acp[/\\]log[/\\]acp-server-t3-[^/\\]+\.log$/;
      expect(h.launches.at(-1)?.args).toEqual([
        "acp",
        "--gemini-dir",
        h.profileDirectory,
        "--app-data-dir",
        "antigravity-acp",
        "--log-file",
        expect.stringMatching(acpLogFilePattern),
      ]);

      // A user's own agy keeps its own state, so it gets no profile flags.
      h.controls.selected = { ...h.controls.selected, managedVersionDirectory: null };
      const userThreadId = ThreadId.make("thread-antigravity-user-agy");
      const userSession = yield* h.instance.orchestrationAdapter.openSession({
        threadId: userThreadId,
        providerSessionId: ProviderSessionId.make("provider-session-user-agy"),
        modelSelection,
        runtimePolicy,
      });
      yield* userSession.ensureThread({
        threadId: userThreadId,
        modelSelection,
        runtimePolicy,
      });
      expect(h.launches.at(-1)?.args).toEqual([
        "acp",
        "--log-file",
        expect.stringMatching(acpLogFilePattern),
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "keys shared CLI processes by signed-in account so account rollover spawns a fresh process",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-shared-home-" });
        const appDirectory = path.join(fakeHome, ".gemini", "antigravity-cli");
        const tokenPath = path.join(appDirectory, ANTIGRAVITY_CLI_TOKEN_FILE);
        const unifiedTokenPath = path.join(appDirectory, ANTIGRAVITY_CLI_UNIFIED_TOKEN_FILE);
        const unifiedMarkerPath = path.join(appDirectory, ANTIGRAVITY_CLI_UNIFIED_SESSION_MARKER);
        yield* fs.makeDirectory(appDirectory, { recursive: true });
        const writeTokenFile = (filePath: string, refreshToken: string, email?: string) =>
          fs.writeFileString(
            filePath,
            JSON.stringify({
              token: { refresh_token: refreshToken, access_token: "access-1" },
              ...(email === undefined ? {} : { id_token_email: email }),
            }),
          );
        const writeCliToken = (refreshToken: string, email?: string) =>
          writeTokenFile(tokenPath, refreshToken, email);
        const writeUnifiedToken = (refreshToken: string, email?: string) =>
          writeTokenFile(unifiedTokenPath, refreshToken, email);

        const h = yield* makeHarness({
          environment: [
            { name: "HOME", value: fakeHome },
            { name: "T3CODE_ANTIGRAVITY_SHARED_PROCESS", value: "1" },
          ],
        });
        h.controls.selected = {
          ...h.first,
          source: "path",
          version: "1.6.1",
          managedVersionDirectory: null,
        };
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-shared-ws-" });
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const agentLaunchCount = () => h.launches.filter((launch) => launch.agent).length;
        const open = (suffix: string) =>
          h.instance.orchestrationAdapter.openSession({
            threadId: ThreadId.make(`thread-shared-${suffix}`),
            providerSessionId: ProviderSessionId.make(`provider-session-shared-${suffix}`),
            modelSelection,
            runtimePolicy,
          });

        yield* writeCliToken("refresh-a", "a@example.com");
        const sessionA1 = yield* open("a1");
        expect(agentLaunchCount()).toBe(1);
        const sessionA2 = yield* open("a2");
        expect(agentLaunchCount()).toBe(1);
        expect(yield* sessionA1.accountChanged!).toBe(false);
        expect(yield* sessionA2.accountChanged!).toBe(false);

        yield* writeCliToken("refresh-b", "b@example.com");
        expect(yield* sessionA1.accountChanged!).toBe(true);

        const sessionB1 = yield* open("b1");
        expect(agentLaunchCount()).toBe(2);
        expect(yield* sessionB1.accountChanged!).toBe(false);
        expect(yield* sessionA1.accountChanged!).toBe(true);

        const sessionB2 = yield* open("b2");
        expect(agentLaunchCount()).toBe(2);
        expect(yield* sessionB2.accountChanged!).toBe(false);

        yield* fs.remove(tokenPath, { force: true });
        const sessionNone = yield* open("none");
        expect(agentLaunchCount()).toBe(3);
        expect(yield* sessionNone.accountChanged!).toBe(false);

        yield* writeCliToken("refresh-flat-1");
        expect(yield* sessionNone.accountChanged!).toBe(true);
        const sessionFlat1 = yield* open("flat1");
        expect(agentLaunchCount()).toBe(4);
        expect(yield* sessionFlat1.accountChanged!).toBe(false);

        yield* writeCliToken("refresh-flat-2");
        expect(yield* sessionFlat1.accountChanged!).toBe(true);
        const sessionFlat2 = yield* open("flat2");
        expect(agentLaunchCount()).toBe(5);
        expect(yield* sessionFlat2.accountChanged!).toBe(false);

        yield* fs.writeFileString(unifiedMarkerPath, "");
        yield* writeUnifiedToken("refresh-unified-1", "u1@example.com");
        expect(yield* sessionFlat2.accountChanged!).toBe(true);
        const sessionUnified1 = yield* open("unified1");
        expect(agentLaunchCount()).toBe(6);
        expect(yield* sessionUnified1.accountChanged!).toBe(false);

        yield* writeUnifiedToken("refresh-unified-2", "u2@example.com");
        expect(yield* sessionUnified1.accountChanged!).toBe(true);
        const sessionUnified2 = yield* open("unified2");
        expect(agentLaunchCount()).toBe(7);
        expect(yield* sessionUnified2.accountChanged!).toBe(false);

        const sessionUnified2Peer = yield* open("unified2-peer");
        expect(agentLaunchCount()).toBe(7);
        expect(yield* sessionUnified2Peer.accountChanged!).toBe(false);
      }).pipe(Effect.scoped),
  );
});
