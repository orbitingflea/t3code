// oxlint-disable effecttsgo/node-builtin-import -- tests spawn a local mock hook script in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { AntigravitySettings, ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import {
  ContextTransferId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ContextTransfer,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { buildServerProvider } from "@t3tools/provider-core/server/snapshotProbe";
import { AgentScope, type AgentScopeShape, agentScopeCommand } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CommandResolutionCache, SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import {
  makeCodexAdapter,
  makeCodexAppServerSpawnCommand,
} from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import {
  CODEX_DEFAULT_INSTANCE_ID,
  CodexProviderCapabilities,
} from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { makeAntigravityAcpAdapterFlavor } from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";
import * as AgentPullRequestEnds from "../../orchestration-v2/AgentPullRequestEnds.ts";
import * as CommandOutputHub from "../../orchestration-v2/CommandOutputHub.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../../orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderHostLive from "../../provider/ProviderHostLive.ts";
import * as AntigravityInstallation from "../../provider/AntigravityInstallation.ts";
import { makeAntigravityProvider } from "../../provider/AntigravityProvider.ts";
import { AntigravityDriver } from "../../provider/Drivers/AntigravityDriver.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import { resolveProviderCompatibility } from "../../provider/providerCompatibility.ts";
import {
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "../../provider/providerStatusCache.ts";
import {
  checkClaudeProviderStatus,
  probeClaudeWorkspaceSnapshot,
} from "../../provider/ClaudeProvider.ts";
import {
  checkCodexProviderStatus,
  withCodexAppServerClient,
} from "../../provider/CodexProvider.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { makeAntigravityTextGeneration } from "../../textGeneration/AntigravityTextGeneration.ts";
import { makeClaudeTextGeneration } from "../../textGeneration/ClaudeTextGeneration.ts";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import {
  ANTIGRAVITY_CLI_TOKEN_FILE,
  bindAntigravityRuntimeState,
  readAntigravitySessionState,
  writeAntigravitySessionState,
} from "../antigravityCliRuntime/antigravityCliRuntime.ts";
import {
  AGENT_LAUNCH_HOOK_ENV,
  EXTERNAL_LAUNCH_HOOK_AUTH,
  LAUNCH_HOOK_ENV,
  LaunchHookNoAvailableAccountError,
  LaunchHookSessionContext,
  acquireEphemeralLaunchHookSession,
  applyLaunchHookAntigravitySpawn,
  applyLaunchHookClaudeEnvironment,
  applyLaunchHookCodexEnvironment,
  applyLaunchHookCommand,
  claudeHostEnvironment,
  codexCapabilitiesWithLaunchHook,
  findLaunchHookNoAvailableAccountError,
  isLaunchHookEnabled,
  launchHookAntigravityRuntimeState,
  launchHookCodexFallbackModels,
  makeLaunchHookIsolatedProbeEnvironment,
  launchHookNoAvailableAccountFailure,
  launchHookRetryDelayMs,
  mapDriverToLaunchHookProvider,
  persistLaunchHookHostConfigDir,
  pruneLaunchHookHostConfigDirs,
  readLaunchHookHostConfigDir,
  readLaunchHookHostConfigDirByNativeId,
  resolveLaunchHookCommand,
  resolveLaunchHookSpawnCommand,
  resolveReusableProviderSessionId,
  runLaunchHookPrepare,
  withHostLaunchHookEnvironment,
  withOptionalEphemeralLaunchHookSession,
  type LaunchHookPreparedSession,
} from "./launchHook.ts";
import {
  decodeWatchEvent,
  makeLaunchHookCoordinator,
  makeLaunchHookWatch,
  parseDeadlineAtMs,
} from "./launchHookWatch.ts";

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex-launch-hook-test");
const CODEX_MODEL: ModelSelection = {
  instanceId: CODEX_INSTANCE_ID,
  model: "gpt-5-codex",
};
const RUNTIME_POLICY: ProviderAdapter.ProviderAdapterRuntimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
};

const fakeHttpServer = HttpServer.HttpServer.of({
  address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43129),
  serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
});

const fakeEnvironment = ServerEnvironment.ServerEnvironment.of({
  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-launch-hook-test")),
  getDescriptor: Effect.die("unused"),
});

function createTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

function writeMockHookScript(dir: string): {
  readonly scriptPath: string;
  readonly logPath: string;
  readonly statePath: string;
  readonly watchControlPath: string;
  readonly hookCommand: string;
  readonly readLog: () => ReadonlyArray<Record<string, unknown>>;
  readonly pushWatchEvent: (event: Record<string, unknown>) => void;
  readonly setMode: (mode: Record<string, unknown>) => void;
} {
  const scriptPath = NodePath.join(dir, "mock-launch-hook.mjs");
  const logPath = NodePath.join(dir, "hook-events.jsonl");
  const statePath = NodePath.join(dir, "hook-state.json");
  const watchControlPath = NodePath.join(dir, "watch-control.jsonl");
  const containersDir = NodePath.join(dir, "containers");
  NodeFS.mkdirSync(containersDir, { recursive: true });
  NodeFS.writeFileSync(statePath, JSON.stringify({ epochs: {}, mode: {} }), "utf8");

  const script = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const sub = process.argv[2];
const logPath = ${JSON.stringify(logPath)};
const statePath = ${JSON.stringify(statePath)};
const controlPath = ${JSON.stringify(watchControlPath)};
const containersDir = ${JSON.stringify(containersDir)};

function appendLog(entry) {
  fs.appendFileSync(logPath, JSON.stringify({ ...entry, pid: process.pid, ts: Date.now() }) + "\\n");
}
function readState() {
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return { epochs: {}, mode: {} };
  }
}
function writeState(state) {
  fs.writeFileSync(statePath, JSON.stringify(state));
}

if (sub === "prepare") {
  const raw = fs.readFileSync(0, "utf8").trim();
  const input = JSON.parse(raw);
  const state = readState();
  if (state.mode?.noAvailableAccount) {
    appendLog({ op: "prepare_denied", input });
    process.stderr.write(JSON.stringify({
      error: "no_available_account",
      retry_after_s: state.mode.retryAfterSeconds ?? 45,
    }) + "\\n");
    process.exit(75);
  }
  const prevEpoch = state.epochs[input.session_id] ?? 0;
  const epoch = prevEpoch + 1;
  state.epochs[input.session_id] = epoch;
  writeState(state);
  const safeId = input.session_id.replace(/[^a-zA-Z0-9._-]/g, "_");
  const hostConfigDir = path.join(containersDir, safeId);
  fs.mkdirSync(hostConfigDir, { recursive: true });
  const leaseId = "lease:" + safeId;
  appendLog({ op: "prepare", input, lease_id: leaseId, lease_epoch: epoch, host_config_dir: hostConfigDir });
  const out = {
    v: 1,
    lease_id: leaseId,
    lease_epoch: epoch,
    host_config_dir: hostConfigDir,
    mounts: state.mode?.omitMounts ? [] : [{ src: hostConfigDir, dst: path.join(containersDir, "mount-" + safeId), rw: true }],
    env: { HOOK_TEST_LEASE: leaseId, HOOK_TEST_EPOCH: String(epoch) },
    extra_args: state.mode?.extraArgs ?? [],
  };
  process.stdout.write(JSON.stringify(out) + "\\n");
  process.exit(0);
}

if (sub === "release") {
  const raw = fs.readFileSync(0, "utf8").trim();
  const input = JSON.parse(raw);
  appendLog({ op: "release", input });
  process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
  process.exit(0);
}

if (sub === "watch") {
  let stopped = false;
  let poll = null;
  const stopWatch = () => {
    if (stopped) return;
    stopped = true;
    if (poll !== null) clearInterval(poll);
    appendLog({ op: "watch_stop" });
    process.exit(0);
  };
  process.on("SIGTERM", stopWatch);
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let idx = buf.indexOf("\\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        try {
          const msg = JSON.parse(line);
          appendLog({ op: "watch_in", msg });
          const state = readState();
          if (msg.cmd === "track" && state.mode?.crashOnce && !state.crashedOnce) {
            state.crashedOnce = true;
            writeState(state);
            appendLog({ op: "watch_crash" });
            process.exit(2);
          }
        } catch {}
      }
      idx = buf.indexOf("\\n");
    }
  });
  process.stdin.on("end", stopWatch);
  let offset = 0;
  poll = setInterval(() => {
    try {
      if (!fs.existsSync(controlPath)) return;
      const content = fs.readFileSync(controlPath, "utf8");
      if (content.length <= offset) return;
      const chunk = content.slice(offset);
      offset = content.length;
      for (const line of chunk.split("\\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsed = JSON.parse(trimmed);
        if (parsed.event === "__crash__") {
          appendLog({ op: "watch_forced_crash" });
          process.exit(3);
        }
        appendLog({ op: "watch_out", event: parsed });
        process.stdout.write(JSON.stringify(parsed) + "\\n");
      }
    } catch {}
  }, 15);
  appendLog({ op: "watch_start" });
}
`;
  NodeFS.writeFileSync(scriptPath, script, { mode: 0o755 });
  return {
    scriptPath,
    logPath,
    statePath,
    watchControlPath,
    hookCommand: `${process.execPath} ${scriptPath}`,
    readLog: () => {
      if (!NodeFS.existsSync(logPath)) return [];
      return NodeFS.readFileSync(logPath, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    pushWatchEvent: (event) => {
      NodeFS.appendFileSync(watchControlPath, `${JSON.stringify(event)}\n`, "utf8");
    },
    setMode: (mode) => {
      const current = JSON.parse(NodeFS.readFileSync(statePath, "utf8")) as Record<string, unknown>;
      NodeFS.writeFileSync(statePath, JSON.stringify({ ...current, mode }), "utf8");
    },
  };
}

function makeSessionManagerTestLayer(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly stateDir: string;
  readonly driver?: ProviderDriverKind;
  readonly instanceId?: ProviderInstanceId;
  readonly idleTimeoutMs?: number;
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly onOpen?: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly prepared: LaunchHookPreparedSession | undefined;
    readonly eventQueue: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
  }) => Effect.Effect<void>;
  readonly onClose?: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly prepared: LaunchHookPreparedSession | undefined;
  }) => Effect.Effect<void>;
  readonly onInterrupt?: (input: {
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
  }) => Effect.Effect<void>;
  readonly onEnsureThread?: (
    input: ProviderAdapter.ProviderAdapterEnsureThreadInput,
  ) => Effect.Effect<OrchestrationV2ProviderThread>;
  readonly onForkThread?: (
    input: ProviderAdapter.ProviderAdapterForkThreadInput,
  ) => Effect.Effect<OrchestrationV2ProviderThread>;
  readonly onEventWritten?: (
    events: ReadonlyArray<OrchestrationV2DomainEvent>,
  ) => Effect.Effect<void>;
}) {
  const driver = options.driver ?? CODEX_DRIVER;
  const instanceId = options.instanceId ?? CODEX_INSTANCE_ID;
  const capabilities =
    driver === CODEX_DRIVER
      ? codexCapabilitiesWithLaunchHook(CodexProviderCapabilities, options.env)
      : AcpProviderCapabilities;

  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(layerDatabase),
  );
  const baseEventSink = EventSink.layer.pipe(
    Layer.provide(Layer.mergeAll(layerStores, layerDatabase)),
  );
  const layerEventSink =
    options.onEventWritten === undefined
      ? baseEventSink
      : Layer.effect(
          EventSink.EventSinkV2,
          Effect.gen(function* () {
            const delegate = yield* EventSink.EventSinkV2;
            return EventSink.EventSinkV2.of({
              ...delegate,
              write: (input) =>
                delegate.write(input).pipe(Effect.tap(() => options.onEventWritten!(input.events))),
            });
          }),
        ).pipe(Layer.provide(baseEventSink));
  const layerMcpRegistry = Layer.effect(
    McpSessionRegistry.McpSessionRegistry,
    McpSessionRegistry.__testing.make(),
  ).pipe(
    Layer.provide(Layer.succeed(HttpServer.HttpServer, fakeHttpServer)),
    Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, fakeEnvironment)),
  );
  const layerServerConfig = Layer.succeed(
    ServerConfig.ServerConfig,
    ServerConfig.ServerConfig.of({
      mode: "web",
      port: 0,
      host: "127.0.0.1",
      cwd: process.cwd(),
      baseDir: options.stateDir,
      staticDir: undefined,
      devUrl: undefined,
      noBrowser: true,
      authToken: undefined,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      stateDir: options.stateDir,
      dbPath: NodePath.join(options.stateDir, "state.sqlite"),
      keybindingsConfigPath: NodePath.join(options.stateDir, "keybindings.json"),
      settingsPath: NodePath.join(options.stateDir, "settings.json"),
      worktreesDir: NodePath.join(options.stateDir, "worktrees"),
      attachmentsDir: NodePath.join(options.stateDir, "attachments"),
      logsDir: NodePath.join(options.stateDir, "logs"),
      serverLogPath: NodePath.join(options.stateDir, "logs", "server.log"),
      providerLogsDir: NodePath.join(options.stateDir, "logs", "providers"),
      providerEventLogPath: NodePath.join(options.stateDir, "logs", "provider-events.ndjson"),
      terminalLogsDir: NodePath.join(options.stateDir, "logs", "terminals"),
      anonymousIdPath: NodePath.join(options.stateDir, "anonymous-id"),
      serverPidPath: NodePath.join(options.stateDir, "server.pid"),
      providerStatusCacheDir: NodePath.join(options.stateDir, "provider-status-cache"),
    } as unknown as ServerConfig.ServerConfig["Service"]),
  );

  const layerAdapter = ProviderAdapterRegistry.layerSingle(
    ProviderAdapter.ProviderAdapter.of({
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (openInput) =>
        Effect.gen(function* () {
          const prepared = yield* LaunchHookSessionContext;
          const now = yield* DateTime.now;
          const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          yield* Effect.addFinalizer(() =>
            (
              options.onClose?.({
                providerSessionId: openInput.providerSessionId,
                prepared,
              }) ?? Effect.void
            ).pipe(Effect.andThen(Queue.shutdown(eventQueue))),
          );
          if (options.onOpen !== undefined) {
            yield* options.onOpen({
              providerSessionId: openInput.providerSessionId,
              prepared,
              eventQueue,
            });
          }
          const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
            instanceId,
            driver,
            providerSessionId: openInput.providerSessionId,
            providerSession: {
              id: openInput.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd: openInput.runtimePolicy.cwd ?? process.cwd(),
              model: openInput.modelSelection.model,
              capabilities,
              lastError: null,
              createdAt: now,
              updatedAt: now,
            },
            events: Stream.fromQueue(eventQueue),
            ...(options.hasPendingBackgroundWork === undefined
              ? {}
              : { hasPendingBackgroundWork: options.hasPendingBackgroundWork }),
            ensureThread: (ensureInput) =>
              options.onEnsureThread !== undefined
                ? options.onEnsureThread(ensureInput)
                : Effect.die("unused"),
            resumeThread: () => Effect.die("unused"),
            startTurn: (turnInput) =>
              Effect.succeed({
                providerThread: turnInput.providerThread,
                providerTurn: {
                  id: ProviderTurnId.make(`pturn:${turnInput.runId}`),
                  providerThreadId: turnInput.providerThread.id,
                  providerSessionId: openInput.providerSessionId,
                  runAttemptId: turnInput.attemptId,
                  nativeTurnRef: null,
                  ordinal: turnInput.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              }),
            steerTurn: () => Effect.die("unused"),
            interruptTurn: (interruptInput) =>
              options.onInterrupt?.({
                providerThreadId: interruptInput.providerThread.id,
                providerTurnId: interruptInput.providerTurnId,
              }) ?? Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: (forkInput) =>
              options.onForkThread !== undefined
                ? options.onForkThread(forkInput)
                : Effect.die("unused"),
          };
          return runtime;
        }),
    }),
  );

  const layerIngestor = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.undefined,
        }),
        layerEventSink,
        IdAllocator.layer,
        layerStores,
        ThreadCommandExecutor.layer,
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveBranchName: () => Effect.succeed(null),
        }),
      ),
    ),
  );

  return Layer.mergeAll(
    layerStores,
    layerEventSink,
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    IdAllocator.layer,
    layerMcpRegistry,
    McpProviderSessions.layer,
    layerServerConfig,
    ProviderSessionManager.layerWithOptions(
      options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs },
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerAdapter,
          layerServerConfig,
          McpProviderSessions.layer,
          ThreadCommandExecutor.layer,
          CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerEventSink, layerStores))),
          layerEventSink,
          IdAllocator.layer,
          layerMcpRegistry,
          layerIngestor,
          layerStores,
          ProviderInstallationGate.layer,
          AgentPullRequestEnds.layer,
          ThreadViewers.layer,
          Layer.succeed(HostProcess.Environment, options.env),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(NodeServices.layer), Layer.provideMerge(NodeCrypto.layer));
}

const seedThread = Effect.fn("launchHook.test.seedThread")(function* (input: {
  readonly threadId: ThreadId;
  readonly driver?: ProviderDriverKind;
  readonly instanceId?: ProviderInstanceId;
  readonly model?: string;
  readonly relationshipToParent?: OrchestrationV2AppThread["lineage"]["relationshipToParent"];
  readonly extraEvents?: ReadonlyArray<OrchestrationV2DomainEvent>;
}) {
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const now = yield* DateTime.now;
  const instanceId = input.instanceId ?? CODEX_INSTANCE_ID;
  const thread: OrchestrationV2AppThread = {
    id: input.threadId,
    projectId: ProjectId.make("project:launch-hook-test"),
    title: "Launch Hook Test Thread",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: input.model ?? "gpt-5-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: input.relationshipToParent ?? null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId: input.threadId }),
        type: "thread.created",
        threadId: input.threadId,
        occurredAt: now,
        payload: thread,
      },
      ...(input.extraEvents ?? []),
    ],
  });
  return thread;
});

const waitForCondition = Effect.fn("launchHook.test.waitForCondition")(function* (
  predicate: () => boolean,
  timeoutMs = 5_000,
) {
  yield* Effect.promise(() =>
    expect.poll(() => predicate(), { timeout: timeoutMs, interval: 15 }).toBe(true),
  );
});

describe("launchHook core protocol and command shaping", () => {
  it.effect(
    "stays default-off when env vars are unset and falls back from T3CODE_LAUNCH_HOOK to AGENT_LAUNCH_HOOK",
    () =>
      Effect.gen(function* () {
        assert.strictEqual(isLaunchHookEnabled({}), false);
        assert.strictEqual(yield* resolveLaunchHookCommand({}), undefined);
        assert.strictEqual(
          yield* resolveLaunchHookCommand({ [LAUNCH_HOOK_ENV]: "   " }),
          undefined,
        );

        assert.deepStrictEqual(
          yield* resolveLaunchHookCommand({ [AGENT_LAUNCH_HOOK_ENV]: "/usr/local/bin/my-hook" }),
          ["/usr/local/bin/my-hook"],
        );
        assert.deepStrictEqual(
          yield* resolveLaunchHookCommand({
            [LAUNCH_HOOK_ENV]: "node /opt/hooks/runner.mjs",
            [AGENT_LAUNCH_HOOK_ENV]: "/usr/local/bin/fallback",
          }),
          ["node", "/opt/hooks/runner.mjs"],
        );

        // Existing executable path with spaces resolves as a single command rather than splitting.
        const spacedDir = createTempDir("t3-launch-hook space ");
        try {
          const spacedHook = NodePath.join(spacedDir, "my hook");
          NodeFS.writeFileSync(spacedHook, "#!/bin/sh\n", { mode: 0o755 });
          assert.deepStrictEqual(
            yield* resolveLaunchHookCommand({ [LAUNCH_HOOK_ENV]: spacedHook }),
            [spacedHook],
          );
        } finally {
          NodeFS.rmSync(spacedDir, { recursive: true, force: true });
        }

        assert.strictEqual(
          mapDriverToLaunchHookProvider(ProviderDriverKind.make("claudeAgent")),
          "claude",
        );
        assert.strictEqual(
          mapDriverToLaunchHookProvider(ProviderDriverKind.make("codex")),
          "codex",
        );
        assert.strictEqual(
          mapDriverToLaunchHookProvider(ProviderDriverKind.make("antigravity")),
          "agy",
        );
        assert.strictEqual(
          mapDriverToLaunchHookProvider(ProviderDriverKind.make("cursor")),
          undefined,
        );
      }),
  );

  it("places bwrap inside AgentScope (systemd-run --scope outer, bwrap inner) and is a no-op when disabled", () => {
    const noop = applyLaunchHookCommand({
      command: "/usr/bin/codex",
      args: ["app-server"],
      session: undefined,
    });
    assert.deepStrictEqual(noop, { command: "/usr/bin/codex", args: ["app-server"] });

    const session: LaunchHookPreparedSession = {
      sessionId: "sess-1",
      provider: "codex",
      leaseId: "lease-1",
      leaseEpoch: 1,
      hostConfigDir: "/home/tester/.agent-containers/sess-1/.codex",
      mounts: [
        {
          src: "/home/tester/.agent-containers/sess-1/.codex",
          dst: "/home/tester/.codex",
          rw: true,
        },
        {
          src: "/home/tester/.agent-containers/_templates/codex",
          dst: "/home/tester/.agent-containers/_templates/codex",
          rw: false,
        },
      ],
      env: {},
      extraArgs: ["--extra-flag"],
    };
    const inner = applyLaunchHookCommand({
      command: "/usr/bin/codex",
      args: ["app-server"],
      session,
    });
    assert.strictEqual(inner.command, "bwrap");
    assert.deepStrictEqual(inner.args, [
      "--dev-bind",
      "/",
      "/",
      "--bind",
      "/home/tester/.agent-containers/sess-1/.codex",
      "/home/tester/.codex",
      "--ro-bind",
      "/home/tester/.agent-containers/_templates/codex",
      "/home/tester/.agent-containers/_templates/codex",
      "--die-with-parent",
      "--",
      "/usr/bin/codex",
      "app-server",
      "--extra-flag",
    ]);

    const outer = agentScopeCommand({
      command: inner.command,
      args: inner.args,
      scope: {
        systemdRun: "/usr/bin/systemd-run",
        runtimeDir: "/run/user/1000",
        slice: "app-t3code-agents.slice",
        unit: "t3code-codex-12345678.scope",
        options: ["--property=TimeoutStopSec=10s"],
      },
    });
    const systemdIdx = outer.args.indexOf("/usr/bin/systemd-run");
    const bwrapIdx = outer.args.indexOf("bwrap");
    const codexIdx = outer.args.indexOf("/usr/bin/codex");
    assert.isTrue(systemdIdx >= 0 && bwrapIdx > systemdIdx && codexIdx > bwrapIdx);
  });

  it.effect(
    "resolveLaunchHookSpawnCommand shapes extendEnv, shell, resolveEnv, context lookup, and trailing dash",
    () =>
      Effect.gen(function* () {
        const seenResolveEnvs: Array<NodeJS.ProcessEnv> = [];
        const stubResolver = (_cmd: string, _platform: NodeJS.Platform, env: NodeJS.ProcessEnv) => {
          seenResolveEnvs.push(env);
          return "C:\\tools\\codex.cmd";
        };
        const withWin32Resolver = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(SpawnExecutableResolution, stubResolver),
            Effect.provideService(CommandResolutionCache, new Map()),
          );

        const spawnEnv: NodeJS.ProcessEnv = { PATH: "C:\\tools", SPAWN_MARKER: "1" };
        const resolveEnv: NodeJS.ProcessEnv = { PATH: "C:\\tools", RESOLVE_MARKER: "1" };
        const mountedSession: LaunchHookPreparedSession = {
          sessionId: "sess-spawn",
          provider: "codex",
          leaseId: "lease-spawn",
          leaseEpoch: 1,
          hostConfigDir: "/tmp/c-spawn",
          mounts: [{ src: "/tmp/c-spawn", dst: "/home/u/.codex", rw: true }],
          env: {},
          extraArgs: ["-c", "hook_extra=true"],
        };
        const directSession: LaunchHookPreparedSession = {
          ...mountedSession,
          mounts: [],
        };

        // 1. Explicit `session: undefined` ignores ambient LaunchHookSessionContext, uses resolveEnv,
        // omits extendEnv, and preserves shell: true from the Windows .cmd resolution.
        const unset = yield* withWin32Resolver(
          resolveLaunchHookSpawnCommand("codex", ["exec", "-"], {
            env: spawnEnv,
            resolveEnv,
            session: undefined,
            preserveTrailingDash: true,
          }).pipe(Effect.provideService(LaunchHookSessionContext, mountedSession)),
        );
        assert.strictEqual(unset.options.env, spawnEnv);
        assert.isFalse("extendEnv" in unset.options);
        assert.strictEqual(unset.options.shell, true);
        assert.strictEqual(seenResolveEnvs.at(-1), resolveEnv);

        // 2. Context-supplied mounted session uses spawn env for resolution, sets extendEnv: false,
        // disables shell when bwrap replaces command, and keeps trailing "-" after extraArgs.
        const wrapped = yield* resolveLaunchHookSpawnCommand(
          "/usr/local/bin/codex",
          ["exec", "--ephemeral", "-"],
          {
            env: spawnEnv,
            resolveEnv,
            preserveTrailingDash: true,
          },
        ).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(LaunchHookSessionContext, mountedSession),
        );
        assert.strictEqual(wrapped.command, "bwrap");
        assert.strictEqual(wrapped.options.env, spawnEnv);
        assert.strictEqual(wrapped.options.extendEnv, false);
        assert.strictEqual(wrapped.options.shell, false);
        assert.deepStrictEqual(wrapped.args.slice(-5), [
          "exec",
          "--ephemeral",
          "-c",
          "hook_extra=true",
          "-",
        ]);

        // 3. Mounted session disables shell: true from Windows .cmd resolution and resolves with spawnEnv.
        const wrappedWin = yield* withWin32Resolver(
          resolveLaunchHookSpawnCommand("codex", ["mcp", "list"], {
            env: spawnEnv,
            resolveEnv,
          }).pipe(Effect.provideService(LaunchHookSessionContext, mountedSession)),
        );
        assert.strictEqual(wrappedWin.command, "bwrap");
        assert.strictEqual(wrappedWin.options.extendEnv, false);
        assert.strictEqual(wrappedWin.options.shell, false);
        assert.strictEqual(seenResolveEnvs.at(-1), spawnEnv);

        // 4. Direct session (mounts: []) preserves shell: true, sets extendEnv: false, and does not
        // spuriously append "-" when args do not end with "-".
        const directWin = yield* withWin32Resolver(
          resolveLaunchHookSpawnCommand("codex", ["mcp", "list"], {
            env: spawnEnv,
            preserveTrailingDash: true,
          }).pipe(Effect.provideService(LaunchHookSessionContext, directSession)),
        );
        assert.strictEqual(directWin.options.extendEnv, false);
        assert.strictEqual(directWin.options.shell, true);
        assert.notStrictEqual(directWin.args.at(-1), "-");
      }),
  );

  it.effect(
    "wraps Codex app-server inside AgentScope with shared: false when hook session is active",
    () =>
      Effect.gen(function* () {
        const seenWraps: Array<{
          command: string;
          args: ReadonlyArray<string>;
          shared: boolean | undefined;
        }> = [];
        const mockAgentScope: AgentScopeShape = {
          ...AgentScope.defaultValue(),
          wrap: (input) => {
            seenWraps.push({ command: input.command, args: input.args, shared: input.shared });
            return Effect.succeed({ command: input.command, args: input.args });
          },
        };
        const session: LaunchHookPreparedSession = {
          sessionId: "sess-codex",
          provider: "codex",
          leaseId: "lease-codex",
          leaseEpoch: 1,
          hostConfigDir: "/tmp/c-codex",
          mounts: [{ src: "/tmp/c-codex", dst: "/home/u/.codex", rw: true }],
          env: {},
          extraArgs: [],
        };
        yield* makeCodexAppServerSpawnCommand({
          command: "/usr/bin/codex",
          args: ["app-server"],
          threadId: "thread-1",
        }).pipe(
          Effect.provideService(AgentScope, mockAgentScope),
          Effect.provideService(LaunchHookSessionContext, session),
        );
        yield* makeCodexAppServerSpawnCommand({
          command: "/usr/bin/codex",
          args: ["app-server"],
          threadId: "thread-2",
        }).pipe(Effect.provideService(AgentScope, mockAgentScope));

        assert.strictEqual(seenWraps.length, 2);
        assert.strictEqual(seenWraps[0]?.command, "bwrap");
        assert.strictEqual(seenWraps[0]?.shared, false);
        assert.strictEqual(seenWraps[1]?.command, "/usr/bin/codex");
        assert.strictEqual(seenWraps[1]?.shared, true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("suppresses custom CODEX_HOME, Antigravity profile flags/GEMINI_HOME, and splits Claude host vs bwrap env", () => {
    const codexSession: LaunchHookPreparedSession = {
      sessionId: "s1",
      provider: "codex",
      leaseId: "l1",
      leaseEpoch: 1,
      hostConfigDir: "/home/u/.agent-containers/s1/.codex",
      mounts: [{ src: "/home/u/.agent-containers/s1/.codex", dst: "/home/u/.codex", rw: true }],
      env: { CUSTOM_CODEX_VAR: "1" },
      extraArgs: [],
    };
    const codexEnv = applyLaunchHookCodexEnvironment(
      { PATH: "/usr/bin", CODEX_HOME: "/custom/codex" },
      codexSession,
    );
    assert.strictEqual(codexEnv.CODEX_HOME, undefined);
    assert.strictEqual(codexEnv.CUSTOM_CODEX_VAR, "1");

    const agySession: LaunchHookPreparedSession = {
      sessionId: "s2",
      provider: "agy",
      leaseId: "l2",
      leaseEpoch: 1,
      hostConfigDir: "/home/u/.agent-containers/s2/.gemini",
      mounts: [{ src: "/home/u/.agent-containers/s2/.gemini", dst: "/home/u/.gemini", rw: true }],
      env: {
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        AGY_ACP_FORCE_FILE_TOKEN_STORAGE: "1",
        DBUS_SESSION_BUS_ADDRESS: "",
      },
      extraArgs: [],
    };
    const agySpawn = applyLaunchHookAntigravitySpawn(
      {
        command: "/opt/agy/agy",
        args: ["acp", "--gemini-dir", "/state/profile", "--app-data-dir", "antigravity-acp"],
        cwd: "/work",
        env: {
          PATH: "/usr/bin",
          GEMINI_HOME: "/state/profile",
          SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
        },
        extendEnv: false,
      },
      { PATH: "/usr/bin" },
      agySession,
    );
    assert.strictEqual(agySpawn.command, "bwrap");
    assert.isFalse(agySpawn.args.includes("--gemini-dir"));
    assert.isFalse(agySpawn.args.includes("--app-data-dir"));
    assert.isTrue(agySpawn.args.includes("/opt/agy/agy"));
    assert.isTrue(agySpawn.args.includes("acp"));
    assert.strictEqual(agySpawn.env?.GEMINI_HOME, undefined);
    assert.strictEqual(agySpawn.env?.SSH_CONNECTION, undefined);
    assert.strictEqual(agySpawn.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.strictEqual(agySpawn.env?.AGY_ACP_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.strictEqual(agySpawn.env?.DBUS_SESSION_BUS_ADDRESS, "");

    const claudeSession: LaunchHookPreparedSession = {
      sessionId: "s3",
      provider: "claude",
      leaseId: "l3",
      leaseEpoch: 1,
      hostConfigDir: "/home/u/.agent-containers/s3/.claude",
      mounts: [{ src: "/home/u/.agent-containers/s3/.claude", dst: "/home/u/.claude", rw: true }],
      env: { CLAUDE_CONFIG_DIR: "/home/u/.claude" },
      extraArgs: [],
    };
    assert.strictEqual(
      applyLaunchHookClaudeEnvironment({ PATH: "/usr/bin" }, claudeSession).CLAUDE_CONFIG_DIR,
      "/home/u/.claude",
    );
    assert.strictEqual(
      claudeHostEnvironment({ PATH: "/usr/bin" }, claudeSession).CLAUDE_CONFIG_DIR,
      "/home/u/.agent-containers/s3/.claude",
    );
  });

  it("handles mounts: [] without bwrap across claude, codex, and agy", () => {
    const claudeSession: LaunchHookPreparedSession = {
      sessionId: "s-direct-claude",
      provider: "claude",
      leaseId: "l-direct-claude",
      leaseEpoch: 1,
      hostConfigDir: "/var/leases/claude-1",
      mounts: [],
      env: { CLAUDE_CONFIG_DIR: "/var/leases/claude-1" },
      extraArgs: [],
    };
    assert.deepStrictEqual(
      applyLaunchHookCommand({
        command: "/usr/bin/claude",
        args: ["--output-format", "stream-json"],
        session: claudeSession,
      }),
      { command: "/usr/bin/claude", args: ["--output-format", "stream-json"] },
    );
    assert.strictEqual(
      applyLaunchHookClaudeEnvironment(
        { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: "/ambient/.claude" },
        claudeSession,
      ).CLAUDE_CONFIG_DIR,
      "/var/leases/claude-1",
    );
    assert.strictEqual(
      claudeHostEnvironment({ PATH: "/usr/bin" }, claudeSession).CLAUDE_CONFIG_DIR,
      "/var/leases/claude-1",
    );

    const codexSession: LaunchHookPreparedSession = {
      sessionId: "s-direct-codex",
      provider: "codex",
      leaseId: "l-direct-codex",
      leaseEpoch: 1,
      hostConfigDir: "/var/leases/codex-1",
      mounts: [],
      env: { CODEX_HOME: "/var/leases/codex-1", EXTRA_TAG: "1" },
      extraArgs: [],
    };
    assert.deepStrictEqual(
      applyLaunchHookCommand({
        command: "/usr/bin/codex",
        args: ["app-server"],
        session: codexSession,
      }),
      { command: "/usr/bin/codex", args: ["app-server"] },
    );
    const codexEnv = applyLaunchHookCodexEnvironment(
      { PATH: "/usr/bin", CODEX_HOME: "/ambient/.codex" },
      codexSession,
    );
    assert.strictEqual(codexEnv.CODEX_HOME, "/var/leases/codex-1");
    assert.strictEqual(codexEnv.EXTRA_TAG, "1");

    const agySession: LaunchHookPreparedSession = {
      sessionId: "s-direct-agy",
      provider: "agy",
      leaseId: "l-direct-agy",
      leaseEpoch: 1,
      hostConfigDir: "/var/leases/agy-1/.gemini",
      mounts: [],
      env: {
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        AGY_ACP_FORCE_FILE_TOKEN_STORAGE: "1",
        DBUS_SESSION_BUS_ADDRESS: "",
      },
      extraArgs: ["--gemini-dir", "/var/leases/agy-1/.gemini", "--app-data-dir", "antigravity-cli"],
    };
    const agySpawn = applyLaunchHookAntigravitySpawn(
      {
        command: "/opt/agy/agy",
        args: ["acp", "--gemini-dir", "/state/profile", "--app-data-dir", "antigravity-acp"],
        cwd: "/work",
        env: {
          PATH: "/usr/bin",
          GEMINI_HOME: "/state/profile",
          SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
        },
        extendEnv: false,
      },
      { PATH: "/usr/bin" },
      agySession,
    );
    assert.strictEqual(agySpawn.command, "/opt/agy/agy");
    assert.deepStrictEqual(agySpawn.args, [
      "acp",
      "--gemini-dir",
      "/var/leases/agy-1/.gemini",
      "--app-data-dir",
      "antigravity-cli",
    ]);
    assert.strictEqual(agySpawn.env?.GEMINI_HOME, undefined);
    assert.strictEqual(agySpawn.env?.SSH_CONNECTION, undefined);
    assert.strictEqual(agySpawn.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.strictEqual(agySpawn.env?.AGY_ACP_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.strictEqual(agySpawn.env?.DBUS_SESSION_BUS_ADDRESS, "");
    assert.deepStrictEqual(launchHookAntigravityRuntimeState(agySession), {
      runtime: "cli",
      root: "/var/leases/agy-1/.gemini",
      appFolder: "antigravity-cli",
    });
  });

  it.effect('runLaunchHookPrepare sends command_kind: "acp" only for agy prepare payloads', () =>
    Effect.gen(function* () {
      const seenPayloads: Array<Record<string, unknown>> = [];
      const runner = ({ stdin }: { readonly stdin: string }) =>
        Effect.sync(() => {
          const parsed = JSON.parse(stdin) as Record<string, unknown>;
          seenPayloads.push(parsed);
          return {
            code: 0,
            stdout: JSON.stringify({
              v: 1,
              lease_id: `lease-${seenPayloads.length}`,
              lease_epoch: 1,
              host_config_dir: "/tmp/lease",
              mounts: [],
              env: {},
              extra_args: [],
            }),
            stderr: "",
          };
        });

      for (const provider of ["agy", "claude", "codex"] as const) {
        yield* runLaunchHookPrepare({
          hookCommand: ["/usr/local/bin/example-hook"],
          payload: {
            v: 1,
            session_id: `sess-${provider}`,
            provider,
            lane: "long",
            cwd: "/tmp/work",
            mode: "host",
            ephemeral: false,
          },
          env: {},
          runner,
        });
      }

      assert.strictEqual(seenPayloads.length, 3);
      assert.strictEqual(seenPayloads[0]?.provider, "agy");
      assert.strictEqual(seenPayloads[0]?.command_kind, "acp");
      assert.strictEqual(seenPayloads[1]?.provider, "claude");
      assert.isFalse("command_kind" in (seenPayloads[1] ?? {}));
      assert.strictEqual(seenPayloads[2]?.provider, "codex");
      assert.isFalse("command_kind" in (seenPayloads[2] ?? {}));
    }),
  );

  it("forces per-thread Codex capabilities when hook is enabled and migrates legacy shared Codex session IDs", () => {
    const offCaps = codexCapabilitiesWithLaunchHook(CodexProviderCapabilities, {});
    assert.strictEqual(offCaps.sessions.supportsMultipleProviderThreadsPerSession, true);

    const onCaps = codexCapabilitiesWithLaunchHook(CodexProviderCapabilities, {
      [LAUNCH_HOOK_ENV]: "/usr/local/bin/hook",
    });
    assert.strictEqual(onCaps.sessions.supportsMultipleProviderThreadsPerSession, false);

    const sharedId = ProviderSessionId.make("provider-session:provider-instance:codex-default");
    const perThreadId = ProviderSessionId.make("provider-session:thread:t1");

    // Legacy shared Codex thread must NOT reuse sharedId when per-thread mode is active.
    assert.strictEqual(
      resolveReusableProviderSessionId({
        existingProviderSessionId: sharedId,
        sharedProviderSessionId: sharedId,
        supportsMultipleProviderThreads: false,
      }),
      undefined,
    );
    // Already-migrated per-thread session ID stays stable.
    assert.strictEqual(
      resolveReusableProviderSessionId({
        existingProviderSessionId: perThreadId,
        sharedProviderSessionId: sharedId,
        supportsMultipleProviderThreads: false,
      }),
      perThreadId,
    );
    // When hook is off (shared mode), sharedId is reused normally.
    assert.strictEqual(
      resolveReusableProviderSessionId({
        existingProviderSessionId: sharedId,
        sharedProviderSessionId: sharedId,
        supportsMultipleProviderThreads: true,
      }),
      sharedId,
    );
  });

  it.effect("persists host_config_dir and Antigravity session state for post-idle reads", () =>
    Effect.gen(function* () {
      const tempDir = createTempDir("t3-launch-hook-persist-");
      try {
        yield* persistLaunchHookHostConfigDir({
          stateDir: tempDir,
          provider: "agy",
          providerSessionId: "psess:agy-1",
          hostConfigDir: "/home/u/.agent-containers/agy-1/.gemini",
          nativeSessionId: "native-agy-uuid-1",
        });
        assert.strictEqual(
          yield* readLaunchHookHostConfigDir({
            stateDir: tempDir,
            provider: "agy",
            providerSessionId: "psess:agy-1",
          }),
          "/home/u/.agent-containers/agy-1/.gemini",
        );
        assert.strictEqual(
          yield* readLaunchHookHostConfigDir({
            stateDir: tempDir,
            provider: "codex",
            providerSessionId: "psess:agy-1",
          }),
          undefined,
        );
        assert.strictEqual(
          yield* readLaunchHookHostConfigDirByNativeId({
            stateDir: tempDir,
            provider: "agy",
            nativeSessionId: "native-agy-uuid-1",
          }),
          "/home/u/.agent-containers/agy-1/.gemini",
        );

        const agyState = launchHookAntigravityRuntimeState({
          sessionId: "psess:agy-1",
          provider: "agy",
          leaseId: "lease-1",
          leaseEpoch: 1,
          hostConfigDir: "/home/u/.agent-containers/agy-1/.gemini",
          mounts: [],
          env: {},
          extraArgs: [],
        });
        yield* writeAntigravitySessionState({
          stateDir: tempDir,
          sessionId: "native-agy-uuid-1",
          state: agyState,
        });
        const loaded = yield* readAntigravitySessionState({
          stateDir: tempDir,
          sessionId: "native-agy-uuid-1",
        });
        assert.deepStrictEqual(loaded, {
          _tag: "found",
          state: {
            root: "/home/u/.agent-containers/agy-1/.gemini",
            appFolder: "antigravity-cli",
          },
        });
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it("maps no_available_account to a retryable usage_limit failure and honors retry_after_s delay", () => {
    const err = new LaunchHookNoAvailableAccountError({
      provider: "claude",
      retryAfterSeconds: 45,
      detail: "No available claude account (retry after 45s).",
    });
    const wrapped = { cause: { cause: err } };
    assert.strictEqual(findLaunchHookNoAvailableAccountError(wrapped), err);

    const now = DateTime.makeUnsafe("2026-12-06T02:00:00.000Z");
    const failure = launchHookNoAvailableAccountFailure(err, now);
    assert.strictEqual(failure.class, "usage_limit");
    assert.strictEqual(failure.code, "no_available_account");
    assert.strictEqual(failure.retryable, true);
    assert.strictEqual(failure.resetAt, "2026-12-06T02:00:45.000Z");

    assert.strictEqual(launchHookRetryDelayMs(Cause.fail(wrapped)), 45_000);
  });

  it.live(
    "decodes no_available_account stderr when retry_after_s is null and reports permission_error as auth_failed",
    () =>
      Effect.gen(function* () {
        const result = yield* Effect.result(
          runLaunchHookPrepare({
            hookCommand: ["/usr/local/bin/example-hook"],
            payload: {
              v: 1,
              provider: "claude",
              session_id: "psess-null-retry",
              lane: "long",
              cwd: "/tmp",
              mode: "host",
              ephemeral: false,
            },
            env: {},
            runner: () =>
              Effect.succeed({
                code: 75,
                stdout: "",
                stderr: JSON.stringify({
                  v: 1,
                  error: "no_available_account",
                  reason: "all_disabled",
                  retry_after_s: null,
                }),
              }),
          }),
        );
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") {
          const found = findLaunchHookNoAvailableAccountError(result.failure);
          assert.isDefined(found);
          assert.strictEqual(found?.provider, "claude");
          assert.strictEqual(found?.retryAfterSeconds, 30);
        }

        const tempDir = createTempDir("t3-launch-hook-auth-report-");
        const mock = writeMockHookScript(tempDir);
        const queuesBySession = new Map<
          string,
          Queue.Queue<ProviderAdapter.ProviderAdapterEvent>
        >();
        try {
          const layer = makeSessionManagerTestLayer({
            env: { [LAUNCH_HOOK_ENV]: mock.hookCommand },
            stateDir: tempDir,
            onOpen: ({ providerSessionId, eventQueue }) =>
              Effect.sync(() => {
                queuesBySession.set(String(providerSessionId), eventQueue);
              }),
          });
          yield* Effect.gen(function* () {
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const now = yield* DateTime.now;
            const threadId = ThreadId.make("thread:perm");
            const providerSessionId = ProviderSessionId.make("psess:perm");
            const providerThreadId = ProviderThreadId.make("pthread:perm");
            yield* seedThread({ threadId });
            yield* manager.open({
              threadId,
              providerSessionId,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            const qPerm = queuesBySession.get(String(providerSessionId))!;
            yield* Queue.offer(qPerm, {
              type: "turn_item.updated",
              driver: CODEX_DRIVER,
              turnItem: {
                id: TurnItemId.make("item:perm"),
                threadId,
                runId: RunId.make("run:perm"),
                nodeId: "node:perm" as never,
                providerThreadId,
                providerTurnId: ProviderTurnId.make("pturn:perm"),
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "error",
                title: "Auth failed",
                failure: {
                  class: "permission_error",
                  code: "token_revoked",
                  message: "Token revoked",
                  retryable: false,
                  resetAt: "not-a-timestamp",
                },
                status: "failed",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
            yield* waitForCondition(() =>
              mock
                .readLog()
                .some(
                  (e) =>
                    e.op === "watch_in" &&
                    (e.msg as Record<string, unknown>).cmd === "report" &&
                    (e.msg as Record<string, unknown>).lease_id === "lease:psess_perm",
                ),
            );
            yield* manager.release({ providerSessionId, reason: "runtime_error" });
          }).pipe(Effect.provide(layer));

          const log = mock.readLog();
          const watchReport = log.find(
            (e) =>
              e.op === "watch_in" &&
              (e.msg as Record<string, unknown>).cmd === "report" &&
              (e.msg as Record<string, unknown>).lease_id === "lease:psess_perm",
          );
          assert.isDefined(watchReport);
          assert.strictEqual(
            (watchReport!.msg as Record<string, unknown>).error_kind,
            "auth_failed",
          );
          assert.isUndefined((watchReport!.msg as Record<string, unknown>).rate_limit);

          const releaseEntry = log.find(
            (e) =>
              e.op === "release" &&
              (e.input as Record<string, unknown>).lease_id === "lease:psess_perm",
          );
          assert.isDefined(releaseEntry);
          assert.deepStrictEqual((releaseEntry!.input as Record<string, unknown>).report, {
            error_kind: "auth_failed",
          });
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it("parses watch NDJSON events and deadlines cleanly", () => {
    assert.deepStrictEqual(
      decodeWatchEvent(
        JSON.stringify({
          event: "restart_required",
          lease_id: "lease-1",
          lease_epoch: 3,
          reason: "cutoff_reached",
          deadline_at: "2026-12-06T03:00:00.000Z",
        }),
      ),
      {
        event: "restart_required",
        leaseId: "lease-1",
        leaseEpoch: 3,
        reason: "cutoff_reached",
        deadlineAtMs: Date.parse("2026-12-06T03:00:00.000Z"),
      },
    );
    assert.deepStrictEqual(
      decodeWatchEvent(
        JSON.stringify({
          event: "restart_required",
          lease_id: "lease-2",
          lease_epoch: 1,
          reason: null,
          deadline_at: null,
        }),
      ),
      {
        event: "restart_required",
        leaseId: "lease-2",
        leaseEpoch: 1,
        reason: "restart_required",
        deadlineAtMs: undefined,
      },
    );
    assert.deepStrictEqual(
      decodeWatchEvent(JSON.stringify({ event: "credential_update", lease_id: "lease-1" })),
      { event: "credential_update" },
    );
    assert.strictEqual(decodeWatchEvent("not-json"), undefined);
    assert.strictEqual(parseDeadlineAtMs(1_765_000_000), 1_765_000_000_000);
    assert.strictEqual(parseDeadlineAtMs(1_765_000_000_123), 1_765_000_000_123);
  });

  it.effect(
    "re-applies Antigravity model with resendCurrentValue: true when launch hook session is active",
    () =>
      Effect.gen(function* () {
        const setConfigCalls: Array<{
          configId: string;
          value: string | boolean;
          options:
            | { readonly allowUnlistedValue?: boolean; readonly resendCurrentValue?: boolean }
            | undefined;
        }> = [];
        const fakeAcpRuntime = {
          initialize: () => Effect.die("unused"),
          start: () => Effect.die("unused"),
          prompt: () => Effect.die("unused"),
          cancel: () => Effect.void,
          setMode: () => Effect.succeed({}),
          setSessionModel: () => Effect.void,
          setConfigOption: (
            configId: string,
            value: string | boolean,
            options?: {
              readonly allowUnlistedValue?: boolean;
              readonly resendCurrentValue?: boolean;
            },
          ) => {
            setConfigCalls.push({ configId, value, options });
            return Effect.succeed({ configOptions: [] });
          },
          setModel: () => Effect.void,
          getConfigOptions: Effect.succeed([]),
          getModeState: Effect.undefined,
          getEvents: () => Stream.empty,
          drainEvents: Effect.void,
          handleReadTextFile: () => Effect.void,
          handleSessionUpdate: () => Effect.void,
          handlePermissionRequest: () => Effect.void,
          request: () => Effect.die("unused"),
          notify: () => Effect.void,
        } as never;

        const flavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("agy-test"),
          selfInvocation: { command: process.execPath, entrypoint: undefined },
          makeRuntime: () => Effect.succeed(fakeAcpRuntime),
          withProcess: (_close, effect) => effect,
          defaultModel: Effect.succeed("gemini-3-pro"),
          profileDirectory: "/tmp/unused",
          digest: yield* Digest.Digest,
          random: yield* SecureRandom.SecureRandom,
          fileSystem: yield* FileSystem.FileSystem,
          path: yield* Path.Path,
          host: { paths: { stateDir: "/tmp/unused", attachmentsDir: "/tmp/unused" } } as never,
        });

        const session: LaunchHookPreparedSession = {
          sessionId: "sess-agy",
          provider: "agy",
          leaseId: "lease-agy",
          leaseEpoch: 1,
          hostConfigDir: "/tmp/agy-container",
          mounts: [],
          env: {},
          extraArgs: [],
        };
        const runtime = yield* flavor
          .makeRuntime({ cwd: "/tmp", mcpServers: [] } as never)
          .pipe(Effect.scoped, Effect.provideService(LaunchHookSessionContext, session));
        yield* runtime.setModel("gemini-3-pro");
        assert.deepStrictEqual(setConfigCalls, [
          {
            configId: "model",
            value: "gemini-3-pro",
            options: { resendCurrentValue: true },
          },
        ]);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("launchHook mock-hook lifecycle integration", () => {
  it.live("enforces default-off zero hook invocation when env var is unset", () =>
    Effect.gen(function* () {
      const tempDir = createTempDir("t3-launch-hook-off-");
      let sawPrepared: LaunchHookPreparedSession | undefined = {
        sessionId: "sentinel",
        provider: "codex",
        leaseId: "sentinel",
        leaseEpoch: 0,
        hostConfigDir: "/sentinel",
        mounts: [],
        env: {},
        extraArgs: [],
      };
      try {
        const layer = makeSessionManagerTestLayer({
          env: {},
          stateDir: tempDir,
          onOpen: ({ prepared }) =>
            Effect.sync(() => {
              sawPrepared = prepared;
            }),
        });
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const threadId = ThreadId.make("thread:off-1");
          yield* seedThread({ threadId });
          const sessionId = ProviderSessionId.make("psess:off-1");
          yield* manager.open({
            threadId,
            providerSessionId: sessionId,
            modelSelection: CODEX_MODEL,
            runtimePolicy: RUNTIME_POLICY,
          });
          assert.strictEqual(sawPrepared, undefined);
          yield* manager.close(sessionId);
        }).pipe(Effect.provide(layer));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.live(
    "runs thread/fork with fork_source_dir after source idle close, then reopens forked thread from its own container",
    () =>
      Effect.gen(function* () {
        const tempDir = createTempDir("t3-launch-hook-fork-");
        const mock = writeMockHookScript(tempDir);
        const queuesBySession = new Map<
          string,
          Queue.Queue<ProviderAdapter.ProviderAdapterEvent>
        >();
        try {
          const layer = makeSessionManagerTestLayer({
            env: { [LAUNCH_HOOK_ENV]: mock.hookCommand },
            stateDir: tempDir,
            onOpen: ({ providerSessionId, eventQueue }) =>
              Effect.sync(() => {
                queuesBySession.set(String(providerSessionId), eventQueue);
              }),
          });
          yield* Effect.gen(function* () {
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const idAllocator = yield* IdAllocator.IdAllocatorV2;
            const now = yield* DateTime.now;
            const sourceThreadId = ThreadId.make("thread:fork-source");
            const sourceSessionId = ProviderSessionId.make("psess:codex-source");
            const sourceRunId = RunId.make("run:source-1");
            const sourceProviderThreadId = ProviderThreadId.make("pthread:source-1");
            const sourceProviderThread: OrchestrationV2ProviderThread = {
              id: sourceProviderThreadId,
              driver: CODEX_DRIVER,
              providerInstanceId: CODEX_INSTANCE_ID,
              providerSessionId: sourceSessionId,
              appThreadId: sourceThreadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: CODEX_DRIVER,
                nativeId: "codex-native-source-42",
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            };
            const sourceRun: OrchestrationV2Run = {
              id: sourceRunId,
              threadId: sourceThreadId,
              ordinal: 1,
              userMessageId: MessageId.make("msg:source-1"),
              providerInstanceId: CODEX_INSTANCE_ID,
              modelSelection: CODEX_MODEL,
              providerThreadId: sourceProviderThreadId,
              activeAttemptId: null,
              rootNodeId: null,
              checkpointId: null,
              status: "completed",
              queuePosition: null,
              contextHandoffId: null,
              requestedAt: now,
              startedAt: now,
              completedAt: now,
            };
            yield* seedThread({
              threadId: sourceThreadId,
              extraEvents: [
                {
                  id: yield* idAllocator.allocate.event({ threadId: sourceThreadId }),
                  type: "provider-thread.updated",
                  threadId: sourceThreadId,
                  occurredAt: now,
                  payload: sourceProviderThread,
                },
                {
                  id: yield* idAllocator.allocate.event({ threadId: sourceThreadId }),
                  type: "run.created",
                  threadId: sourceThreadId,
                  occurredAt: now,
                  payload: sourceRun,
                },
              ],
            });

            // 1. Open source Codex thread, emit native thread id, then idle-close it.
            yield* manager.open({
              threadId: sourceThreadId,
              providerSessionId: sourceSessionId,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            yield* manager.release({
              providerSessionId: sourceSessionId,
              reason: "idle_timeout",
            });

            const persistedSourceDir = yield* readLaunchHookHostConfigDir({
              stateDir: tempDir,
              provider: "codex",
              providerSessionId: String(sourceSessionId),
            });
            assert.isDefined(persistedSourceDir);

            // 2. Create forked target thread with a pending native fork transfer.
            const forkThreadId = ThreadId.make("thread:fork-target");
            const forkSessionId = ProviderSessionId.make("psess:codex-fork");
            const transfer: OrchestrationV2ContextTransfer = {
              id: ContextTransferId.make("transfer:fork-1"),
              type: "fork",
              sourceThreadId,
              targetThreadId: forkThreadId,
              sourcePoint: { threadId: sourceThreadId, runId: sourceRunId },
              basePoint: null,
              sourceProviderInstanceId: CODEX_INSTANCE_ID,
              targetProviderInstanceId: CODEX_INSTANCE_ID,
              targetRunId: null,
              status: "pending",
              resolution: null,
              createdBy: "user",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: null,
            };
            yield* seedThread({
              threadId: forkThreadId,
              extraEvents: [
                {
                  id: yield* idAllocator.allocate.event({ threadId: forkThreadId }),
                  type: "context-transfer.created",
                  threadId: forkThreadId,
                  occurredAt: now,
                  payload: transfer,
                },
              ],
            });

            yield* manager.open({
              threadId: forkThreadId,
              providerSessionId: forkSessionId,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            // Simulate fork producing its own native thread id, then idle close and reopen.
            const forkQueue = queuesBySession.get(String(forkSessionId))!;
            yield* Queue.offer(forkQueue, {
              type: "provider_thread.updated",
              driver: CODEX_DRIVER,
              providerThread: {
                ...sourceProviderThread,
                id: ProviderThreadId.make("pthread:fork-1"),
                providerSessionId: forkSessionId,
                appThreadId: forkThreadId,
                nativeThreadRef: {
                  driver: CODEX_DRIVER,
                  nativeId: "codex-native-fork-99",
                  strength: "strong",
                },
              },
            });
            yield* waitForCondition(() =>
              mock
                .readLog()
                .some(
                  (e) =>
                    e.op === "prepare" &&
                    (e.input as Record<string, unknown>).session_id === String(forkSessionId),
                ),
            );
            yield* waitForCondition(
              () =>
                NodeFS.existsSync(NodePath.join(tempDir, "launch-hook-sessions")) &&
                NodeFS.readdirSync(NodePath.join(tempDir, "launch-hook-sessions")).filter((name) =>
                  name.endsWith(".json"),
                ).length >= 3,
            );
            assert.isDefined(
              yield* readLaunchHookHostConfigDirByNativeId({
                stateDir: tempDir,
                provider: "codex",
                nativeSessionId: "codex-native-fork-99",
              }),
            );
            yield* manager.release({ providerSessionId: forkSessionId, reason: "idle_timeout" });

            // Reopen forked thread after idle close with its own native ID.
            yield* manager.open({
              threadId: forkThreadId,
              providerSessionId: forkSessionId,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
              initialNativeThreadId: "codex-native-fork-99",
            });
            yield* manager.close(forkSessionId);
          }).pipe(Effect.provide(layer));

          const prepares = mock.readLog().filter((e) => e.op === "prepare");
          assert.strictEqual(prepares.length, 3);
          const forkPrepareInput = prepares[1]!.input as Record<string, unknown>;
          assert.strictEqual(forkPrepareInput.session_id, "psess:codex-fork");
          assert.strictEqual(forkPrepareInput.resume_id, "codex-native-source-42");
          assert.strictEqual(forkPrepareInput.fork_source_dir, prepares[0]!.host_config_dir);

          const reopenPrepareInput = prepares[2]!.input as Record<string, unknown>;
          assert.strictEqual(reopenPrepareInput.session_id, "psess:codex-fork");
          assert.strictEqual(reopenPrepareInput.resume_id, "codex-native-fork-99");
          assert.strictEqual(reopenPrepareInput.fork_source_dir, undefined);

          const releases = mock.readLog().filter((e) => e.op === "release");
          const forkFirstRelease = releases.find(
            (e) => (e.input as Record<string, unknown>).lease_id === "lease:psess_codex-fork",
          );
          assert.strictEqual(
            (forkFirstRelease?.input as Record<string, unknown> | undefined)?.native_session_id,
            "codex-native-fork-99",
          );
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "enforces stop-before-write on idle restart_required, ignores stale epochs & credential_update, and shares one watch process",
    () =>
      Effect.gen(function* () {
        const tempDir = createTempDir("t3-launch-hook-restart-");
        const mock = writeMockHookScript(tempDir);
        const timeline: Array<string> = [];
        try {
          const layer = makeSessionManagerTestLayer({
            env: { [LAUNCH_HOOK_ENV]: mock.hookCommand },
            stateDir: tempDir,
            onOpen: ({ prepared }) =>
              Effect.sync(() => {
                timeline.push(`open:${prepared?.leaseId}:${prepared?.leaseEpoch}`);
              }),
            onClose: ({ prepared }) =>
              Effect.sync(() => {
                timeline.push(`process_closed:${prepared?.leaseId}:${prepared?.leaseEpoch}`);
              }),
          });
          yield* Effect.gen(function* () {
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const t1 = ThreadId.make("thread:watch-1");
            const t2 = ThreadId.make("thread:watch-2");
            yield* seedThread({ threadId: t1 });
            yield* seedThread({ threadId: t2 });
            const s1 = ProviderSessionId.make("psess:watch-1");
            const s2 = ProviderSessionId.make("psess:watch-2");

            yield* manager.open({
              threadId: t1,
              providerSessionId: s1,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            yield* manager.open({
              threadId: t2,
              providerSessionId: s2,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });

            // Wait until watch received both tracks.
            yield* waitForCondition(
              () =>
                mock
                  .readLog()
                  .filter(
                    (e) =>
                      e.op === "watch_in" && (e.msg as Record<string, unknown>).cmd === "track",
                  ).length >= 2,
            );

            // Single process-wide watch subprocess!
            const watchStarts = mock.readLog().filter((e) => e.op === "watch_start");
            assert.strictEqual(watchStarts.length, 1);

            // credential_update and stale epoch must NOT disturb live session s1.
            mock.pushWatchEvent({ event: "credential_update", lease_id: "lease:psess_watch-1" });
            mock.pushWatchEvent({
              event: "restart_required",
              lease_id: "lease:psess_watch-1",
              lease_epoch: 0,
              reason: "stale_epoch",
            });
            yield* waitForCondition(() =>
              mock
                .readLog()
                .some(
                  (e) =>
                    e.op === "watch_out" &&
                    (e.event as Record<string, unknown>).reason === "stale_epoch",
                ),
            );
            assert.strictEqual(yield* manager.isLive(s1), true);

            // Valid restart_required on idle s1 immediately closes s1 -> releases epoch 1!
            mock.pushWatchEvent({
              event: "restart_required",
              lease_id: "lease:psess_watch-1",
              lease_epoch: 1,
              reason: "cutoff_reached",
            });
            yield* waitForCondition(() =>
              mock
                .readLog()
                .some(
                  (e) =>
                    e.op === "release" &&
                    (e.input as Record<string, unknown>).lease_id === "lease:psess_watch-1" &&
                    (e.input as Record<string, unknown>).lease_epoch === 1,
                ),
            );
            assert.strictEqual(yield* manager.isLive(s1), false);
            assert.strictEqual(yield* manager.isLive(s2), true);

            // Reopen s1 gets epoch 2 cleanly AFTER release(epoch=1).
            yield* manager.open({
              threadId: t1,
              providerSessionId: s1,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            yield* manager.close(s1);
            yield* manager.close(s2);
          }).pipe(Effect.provide(layer));

          const s1Log = mock
            .readLog()
            .filter(
              (e) =>
                (e.op === "prepare" && e.lease_id === "lease:psess_watch-1") ||
                (e.op === "release" &&
                  (e.input as Record<string, unknown>).lease_id === "lease:psess_watch-1"),
            );
          assert.deepStrictEqual(
            s1Log.map((e) =>
              e.op === "prepare"
                ? `prepare:${e.lease_epoch}`
                : `release:${(e.input as Record<string, unknown>).lease_epoch}:${(e.input as Record<string, unknown>).reason}`,
            ),
            [
              "prepare:1",
              "release:1:credentials_changed",
              "prepare:2",
              "release:2:manual_shutdown",
            ],
          );
          // Process closed BEFORE epoch 2 opened!
          assert.isTrue(
            timeline.indexOf("process_closed:lease:psess_watch-1:1") <
              timeline.indexOf("open:lease:psess_watch-1:2"),
          );
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "defers restart_required until turn boundary when busy, and interrupts + closes when deadline_at is reached",
    () =>
      Effect.gen(function* () {
        const tempDir = createTempDir("t3-launch-hook-busy-");
        const mock = writeMockHookScript(tempDir);
        const queuesBySession = new Map<
          string,
          Queue.Queue<ProviderAdapter.ProviderAdapterEvent>
        >();
        const interrupts: Array<string> = [];
        const deadlineStoppedRecorded = yield* Deferred.make<void>();
        try {
          const layer = makeSessionManagerTestLayer({
            env: { [LAUNCH_HOOK_ENV]: mock.hookCommand },
            stateDir: tempDir,
            onOpen: ({ providerSessionId, eventQueue }) =>
              Effect.sync(() => {
                queuesBySession.set(String(providerSessionId), eventQueue);
              }),
            onInterrupt: ({ providerTurnId }) =>
              Effect.sync(() => {
                interrupts.push(String(providerTurnId));
              }),
            onEventWritten: (events) =>
              events.some(
                (event) =>
                  event.type === "provider-session.updated" &&
                  event.payload.id === ProviderSessionId.make("psess:deadline") &&
                  event.payload.status === "stopped",
              )
                ? Deferred.succeed(deadlineStoppedRecorded, undefined).pipe(Effect.asVoid)
                : Effect.void,
          });
          yield* Effect.gen(function* () {
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const idAllocator = yield* IdAllocator.IdAllocatorV2;
            const now = yield* DateTime.now;

            // Case 1: Turn-boundary release (busy turn finishes cleanly before any deadline).
            const tBoundary = ThreadId.make("thread:boundary");
            const sBoundary = ProviderSessionId.make("psess:boundary");
            const ptBoundary = ProviderThreadId.make("pthread:boundary");
            yield* seedThread({
              threadId: tBoundary,
              extraEvents: [
                {
                  id: yield* idAllocator.allocate.event({ threadId: tBoundary }),
                  type: "provider-thread.updated",
                  threadId: tBoundary,
                  occurredAt: now,
                  payload: {
                    id: ptBoundary,
                    driver: CODEX_DRIVER,
                    providerInstanceId: CODEX_INSTANCE_ID,
                    providerSessionId: sBoundary,
                    appThreadId: tBoundary,
                    ownerNodeId: null,
                    nativeThreadRef: null,
                    nativeConversationHeadRef: null,
                    status: "idle",
                    firstRunOrdinal: 1,
                    lastRunOrdinal: 1,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  },
                },
              ],
            });
            const runtimeBoundary = yield* manager.open({
              threadId: tBoundary,
              providerSessionId: sBoundary,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            const appThread = (yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(
              tBoundary,
              [],
            )).thread;
            yield* runtimeBoundary.startTurn({
              appThread,
              threadId: tBoundary,
              runId: RunId.make("run:b1"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: "attempt:b1" as never,
              rootNodeId: "node:b1" as never,
              providerThread: {
                id: ptBoundary,
                driver: CODEX_DRIVER,
                providerInstanceId: CODEX_INSTANCE_ID,
                providerSessionId: sBoundary,
                appThreadId: tBoundary,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              },
              message: {
                messageId: MessageId.make("msg:b1"),
                text: "hi",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });

            yield* waitForCondition(() =>
              mock
                .readLog()
                .some(
                  (e) =>
                    e.op === "watch_in" &&
                    (e.msg as Record<string, unknown>).lease_id === "lease:psess_boundary",
                ),
            );

            // Send restart_required without imminent deadline -> must stay live while turn runs.
            mock.pushWatchEvent({
              event: "restart_required",
              lease_id: "lease:psess_boundary",
              lease_epoch: 1,
              reason: "rollover",
            });
            yield* waitForCondition(() =>
              mock
                .readLog()
                .some(
                  (e) =>
                    e.op === "watch_out" &&
                    (e.event as Record<string, unknown>).reason === "rollover",
                ),
            );
            assert.strictEqual(yield* manager.isLive(sBoundary), true);

            // Emit turn error report + turn.terminal -> subscribers receive turn.terminal cleanly before release!
            const boundarySubscription = yield* runtimeBoundary.subscribeEvents!();
            const boundarySubscriberFiber = yield* boundarySubscription.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
              Effect.forkChild,
            );
            const qBoundary = queuesBySession.get(String(sBoundary))!;
            yield* Queue.offer(qBoundary, {
              type: "turn_item.updated",
              driver: CODEX_DRIVER,
              turnItem: {
                id: TurnItemId.make("item:err-1"),
                threadId: tBoundary,
                runId: RunId.make("run:b1"),
                nodeId: "node:b1" as never,
                providerThreadId: ptBoundary,
                providerTurnId: ProviderTurnId.make("pturn:run:b1"),
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "error",
                title: "Rate limit",
                failure: {
                  class: "usage_limit",
                  code: "quota_exhausted",
                  message: "Quota exhausted",
                  retryable: true,
                  resetAt: "2026-12-06T04:00:00.000Z",
                },
                status: "failed",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
            yield* Queue.offer(qBoundary, {
              type: "turn.terminal",
              driver: CODEX_DRIVER,
              providerThreadId: ptBoundary,
              providerTurnId: ProviderTurnId.make("pturn:run:b1"),
              runOrdinal: 1,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            const observedBoundaryEvents = yield* Fiber.join(boundarySubscriberFiber);
            assert.isTrue(
              Array.from(observedBoundaryEvents).some(
                (ev) => ev.type === "turn.terminal" && ev.status === "completed",
              ),
            );
            yield* waitForCondition(() =>
              mock
                .readLog()
                .some(
                  (e) =>
                    e.op === "release" &&
                    (e.input as Record<string, unknown>).lease_id === "lease:psess_boundary",
                ),
            );
            assert.strictEqual(yield* manager.isLive(sBoundary), false);

            // Case 2: Busy turn hitting deadline_at -> forcibly interrupts and closes!
            const tDeadline = ThreadId.make("thread:deadline");
            const sDeadline = ProviderSessionId.make("psess:deadline");
            const ptDeadline = ProviderThreadId.make("pthread:deadline");
            yield* seedThread({
              threadId: tDeadline,
              extraEvents: [
                {
                  id: yield* idAllocator.allocate.event({ threadId: tDeadline }),
                  type: "provider-thread.updated",
                  threadId: tDeadline,
                  occurredAt: now,
                  payload: {
                    id: ptDeadline,
                    driver: CODEX_DRIVER,
                    providerInstanceId: CODEX_INSTANCE_ID,
                    providerSessionId: sDeadline,
                    appThreadId: tDeadline,
                    ownerNodeId: null,
                    nativeThreadRef: null,
                    nativeConversationHeadRef: null,
                    status: "idle",
                    firstRunOrdinal: 1,
                    lastRunOrdinal: 1,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  },
                },
              ],
            });
            const runtimeDeadline = yield* manager.open({
              threadId: tDeadline,
              providerSessionId: sDeadline,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            const deadlineThread =
              (yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(tDeadline, []))
                .thread;
            yield* runtimeDeadline.startTurn({
              appThread: deadlineThread,
              threadId: tDeadline,
              runId: RunId.make("run:d1"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: "attempt:d1" as never,
              rootNodeId: "node:d1" as never,
              providerThread: {
                id: ptDeadline,
                driver: CODEX_DRIVER,
                providerInstanceId: CODEX_INSTANCE_ID,
                providerSessionId: sDeadline,
                appThreadId: tDeadline,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              },
              message: {
                messageId: MessageId.make("msg:d1"),
                text: "long task",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            const qDeadline = queuesBySession.get(String(sDeadline))!;
            yield* Queue.offer(qDeadline, {
              type: "provider_turn.updated",
              driver: CODEX_DRIVER,
              providerTurn: {
                id: ProviderTurnId.make("pturn:run:d1"),
                providerThreadId: ptDeadline,
                nodeId: NodeId.make("node:d1"),
                runAttemptId: "attempt:d1" as never,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            });
            yield* waitForCondition(() =>
              mock
                .readLog()
                .some(
                  (e) =>
                    e.op === "watch_in" &&
                    (e.msg as Record<string, unknown>).lease_id === "lease:psess_deadline",
                ),
            );
            const deadlineIso = DateTime.formatIso(
              DateTime.add(yield* DateTime.now, { milliseconds: 80 }),
            );
            mock.pushWatchEvent({
              event: "restart_required",
              lease_id: "lease:psess_deadline",
              lease_epoch: 1,
              reason: "token_expiry",
              deadline_at: deadlineIso,
            });
            yield* waitForCondition(() =>
              mock
                .readLog()
                .some(
                  (e) =>
                    e.op === "release" &&
                    (e.input as Record<string, unknown>).lease_id === "lease:psess_deadline",
                ),
            );
            assert.strictEqual(yield* manager.isLive(sDeadline), false);
            assert.include(interrupts, "pturn:run:d1");

            // Verify releaseEntry finished writeReleaseRecords (not interrupted by closing sessionScope).
            yield* Deferred.await(deadlineStoppedRecorded);
            const eventStore = yield* EventStore.EventStoreV2;
            const sessionEvents = Array.from(
              yield* Stream.runCollect(
                eventStore.read({
                  threadId: tDeadline,
                  eventType: "provider-session.updated",
                }),
              ),
            );
            assert.isTrue(
              sessionEvents.some(
                (stored) =>
                  stored.event.type === "provider-session.updated" &&
                  stored.event.payload.id === sDeadline &&
                  stored.event.payload.status === "stopped",
              ),
            );
          }).pipe(Effect.provide(layer));

          // Verify report was forwarded over watch AND included on release.
          const log = mock.readLog();
          assert.isTrue(
            log.some(
              (e) =>
                e.op === "watch_in" &&
                (e.msg as Record<string, unknown>).cmd === "report" &&
                (e.msg as Record<string, unknown>).error_kind === "quota_exhausted" &&
                ((e.msg as Record<string, unknown>).rate_limit as { reset_at?: unknown })
                  ?.reset_at ===
                  Date.parse("2026-12-06T04:00:00.000Z") / 1_000,
            ),
          );
          const boundaryRelease = log.find(
            (e) =>
              e.op === "release" &&
              (e.input as Record<string, unknown>).lease_id === "lease:psess_boundary",
          );
          assert.isDefined(boundaryRelease);
          assert.deepStrictEqual((boundaryRelease!.input as Record<string, unknown>).report, {
            error_kind: "quota_exhausted",
            rate_limit: { reset_at: Date.parse("2026-12-06T04:00:00.000Z") / 1_000 },
          });
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "fails open with LaunchHookNoAvailableAccountError without invoking adapter.openSession when no account is available",
    () =>
      Effect.gen(function* () {
        const tempDir = createTempDir("t3-launch-hook-noacct-");
        const mock = writeMockHookScript(tempDir);
        mock.setMode({ noAvailableAccount: true, retryAfterSeconds: 60 });
        let adapterOpened = false;
        try {
          const layer = makeSessionManagerTestLayer({
            env: { [LAUNCH_HOOK_ENV]: mock.hookCommand },
            stateDir: tempDir,
            onOpen: () =>
              Effect.sync(() => {
                adapterOpened = true;
              }),
          });
          const exit = yield* Effect.gen(function* () {
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const threadId = ThreadId.make("thread:no-acct");
            yield* seedThread({ threadId });
            return yield* Effect.result(
              manager.open({
                threadId,
                providerSessionId: ProviderSessionId.make("psess:no-acct"),
                modelSelection: CODEX_MODEL,
                runtimePolicy: RUNTIME_POLICY,
              }),
            );
          }).pipe(Effect.provide(layer));
          assert.strictEqual(adapterOpened, false);
          assert.strictEqual(exit._tag, "Failure");
          if (exit._tag === "Failure") {
            const found = findLaunchHookNoAvailableAccountError(exit.failure);
            assert.isDefined(found);
            assert.strictEqual(found?.retryAfterSeconds, 60);
          }
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.live("reconnects watch after unexpected exit and replays track for all active leases", () =>
    Effect.gen(function* () {
      const tempDir = createTempDir("t3-launch-hook-reconnect-");
      const mock = writeMockHookScript(tempDir);
      mock.setMode({ crashOnce: true });
      const restartEvents: Array<string> = [];
      try {
        const scope = yield* Scope.make();
        const watch = yield* makeLaunchHookWatch({
          hookCommand: [process.execPath, mock.scriptPath],
          env: process.env,
          scope,
          initialBackoffMs: 25,
          maxBackoffMs: 100,
          onRestartRequired: (event) =>
            Effect.sync(() => {
              restartEvents.push(`${event.leaseId}:${event.leaseEpoch}`);
            }),
        });
        yield* watch.track({
          leaseId: "lease:reconnect-1",
          leaseEpoch: 2,
          provider: "claude",
          hostConfigDir: "/tmp/c1",
        });
        yield* waitForCondition(
          () =>
            mock.readLog().filter((e) => e.op === "watch_start").length >= 2 &&
            mock
              .readLog()
              .filter(
                (e) =>
                  e.op === "watch_in" &&
                  (e.msg as Record<string, unknown>).cmd === "track" &&
                  (e.msg as Record<string, unknown>).lease_id === "lease:reconnect-1",
              ).length >= 2,
        );
        mock.pushWatchEvent({
          event: "restart_required",
          lease_id: "lease:reconnect-1",
          lease_epoch: 2,
          reason: "after_reconnect",
        });
        yield* waitForCondition(() => restartEvents.length === 1);
        assert.deepStrictEqual(restartEvents, ["lease:reconnect-1:2"]);
        yield* Scope.close(scope, Exit.void);
        assert.isTrue(mock.readLog().some((e) => e.op === "watch_stop"));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "reaps per-thread Codex sessions after the 2-minute idle timeout when hook is enabled",
    () =>
      Effect.gen(function* () {
        const tempDir = createTempDir("t3-launch-hook-idle2m-");
        const mock = writeMockHookScript(tempDir);
        const closed = yield* Deferred.make<void>();
        const sessionId = ProviderSessionId.make("psess:codex-idle-2m");
        let sawPrepared: LaunchHookPreparedSession | undefined;
        try {
          const layer = makeSessionManagerTestLayer({
            env: { [LAUNCH_HOOK_ENV]: mock.hookCommand },
            stateDir: tempDir,
            onOpen: ({ prepared }) =>
              Effect.sync(() => {
                sawPrepared = prepared;
              }),
            onClose: () => Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
          });
          yield* Effect.gen(function* () {
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const threadId = ThreadId.make("thread:codex-idle-2m");
            yield* seedThread({ threadId });
            const runtime = yield* manager.open({
              threadId,
              providerSessionId: sessionId,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            assert.strictEqual(
              runtime.providerSession.capabilities.sessions
                .supportsMultipleProviderThreadsPerSession,
              false,
            );
            assert.isDefined(sawPrepared);
            yield* TestClock.adjust(Duration.millis(119_000));
            assert.strictEqual(yield* manager.isLive(sessionId), true);
            yield* TestClock.adjust(Duration.millis(2_000));
            yield* Deferred.await(closed);
            assert.strictEqual(yield* manager.isLive(sessionId), false);
            yield* waitForCondition(() =>
              mock
                .readLog()
                .some(
                  (e) =>
                    e.op === "release" &&
                    (e.input as Record<string, unknown>).lease_id === sawPrepared?.leaseId &&
                    (e.input as Record<string, unknown>).reason === "idle_timeout",
                ),
            );
          }).pipe(Effect.provide(layer));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "does not leak an acquired lease when prepareForSession is interrupted during host_config_dir persistence",
    () =>
      Effect.gen(function* () {
        const tempDir = createTempDir("t3-launch-hook-interrupt-");
        const writeStarted = yield* Deferred.make<void>();
        const releaseCalls: Array<Record<string, unknown>> = [];
        try {
          const layerScope = yield* Scope.make();
          const sessionScope = yield* Scope.make();
          const baseFs = yield* FileSystem.FileSystem;
          const blockingFs = {
            ...baseFs,
            open: () =>
              Deferred.succeed(writeStarted, undefined).pipe(Effect.andThen(Effect.never)),
            writeFileString: () =>
              Deferred.succeed(writeStarted, undefined).pipe(Effect.andThen(Effect.never)),
          } as unknown as FileSystem.FileSystem;
          const coordinator = yield* makeLaunchHookCoordinator({
            env: { [LAUNCH_HOOK_ENV]: "/fake/hook" },
            stateDir: tempDir,
            layerScope,
            fileSystem: blockingFs,
            projectionStore: {
              getThreadRecords: () => Effect.succeed({ thread: undefined, contextTransfers: [] }),
            } as unknown as ProjectionStore.ProjectionStoreV2["Service"],
            isSessionBusy: () => Effect.succeed(false),
            interruptActiveTurn: () => Effect.void,
            releaseSessionForCredentialsChanged: () => Effect.void,
            runner: ({ args, stdin }) =>
              Effect.sync(() => {
                const sub = args.at(-1);
                if (sub === "prepare") {
                  return {
                    code: 0,
                    stdout: JSON.stringify({
                      v: 1,
                      lease_id: "lease-interrupt-1",
                      lease_epoch: 1,
                      host_config_dir: NodePath.join(tempDir, "cfg"),
                      mounts: [],
                      env: {},
                      extra_args: [],
                    }),
                    stderr: "",
                  };
                }
                releaseCalls.push(JSON.parse(stdin) as Record<string, unknown>);
                return { code: 0, stdout: '{"ok":true}\n', stderr: "" };
              }),
          });

          const prepareFiber = yield* coordinator
            .prepareForSession({
              providerSessionId: ProviderSessionId.make("psess:interrupt-1"),
              threadId: ThreadId.make("thread:interrupt-1"),
              driver: CODEX_DRIVER,
              modelSelection: CODEX_MODEL,
              cwd: tempDir,
              sessionScope,
            })
            .pipe(Effect.forkChild);

          yield* Deferred.await(writeStarted);
          yield* Fiber.interrupt(prepareFiber);
          const exit = yield* Fiber.await(prepareFiber);
          assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
          yield* Scope.close(sessionScope, Exit.void);
          yield* Scope.close(layerScope, Exit.void);

          assert.strictEqual(releaseCalls.length, 1);
          assert.strictEqual(releaseCalls[0]?.lease_id, "lease-interrupt-1");
          assert.strictEqual(releaseCalls[0]?.lease_epoch, 1);
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("ignores per-instance Codex env overrides when computing launch-hook capabilities", () =>
    Effect.gen(function* () {
      const tempDir = createTempDir("t3-launch-hook-codex-caps-");
      const fakeServerConfig = ServerConfig.ServerConfig.of({
        stateDir: tempDir,
        baseDir: tempDir,
      } as unknown as ServerConfig.ServerConfig["Service"]);
      const fakeClientFactory = { open: () => Effect.die("unused") };
      const defaultCodexSettings = {
        enabled: true,
        binaryPath: "codex",
        homePath: "",
        shadowHomePath: "",
        launchArgs: "",
        customModels: [],
      };
      try {
        // Host unset, per-instance sets hook -> must stay shared (matching ProviderSessionManager).
        const hostOffAdapter = yield* makeCodexAdapter({
          instanceId: CODEX_DEFAULT_INSTANCE_ID,
          settings: defaultCodexSettings,
          environment: { [LAUNCH_HOOK_ENV]: "/usr/local/bin/hook" },
          clientFactory: fakeClientFactory,
          digest: yield* Digest.Digest,
          fileSystem: yield* FileSystem.FileSystem,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          sampleUsage: { record: () => Effect.void },
          serverConfig: fakeServerConfig,
        }).pipe(Effect.provideService(HostProcess.Environment, {}));
        assert.strictEqual(
          (yield* hostOffAdapter.getCapabilities()).sessions
            .supportsMultipleProviderThreadsPerSession,
          true,
        );

        // Host set, per-instance blanks hook -> must stay per-thread (matching ProviderSessionManager).
        const hostOnAdapter = yield* makeCodexAdapter({
          instanceId: CODEX_DEFAULT_INSTANCE_ID,
          settings: defaultCodexSettings,
          environment: { [LAUNCH_HOOK_ENV]: "" },
          clientFactory: fakeClientFactory,
          digest: yield* Digest.Digest,
          fileSystem: yield* FileSystem.FileSystem,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          sampleUsage: { record: () => Effect.void },
          serverConfig: fakeServerConfig,
        }).pipe(
          Effect.provideService(HostProcess.Environment, {
            [LAUNCH_HOOK_ENV]: "/usr/local/bin/hook",
          }),
        );
        assert.strictEqual(
          (yield* hostOnAdapter.getCapabilities()).sessions
            .supportsMultipleProviderThreadsPerSession,
          false,
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
          McpProviderSessions.layer,
          ServerSettings.layerTest(),
        ),
      ),
    ),
  );

  it.live("omits foreign resume_id and fork_source_dir on cross-provider pending fork", () =>
    Effect.gen(function* () {
      const tempDir = createTempDir("t3-launch-hook-cross-fork-");
      const mock = writeMockHookScript(tempDir);
      try {
        const layer = makeSessionManagerTestLayer({
          env: { [LAUNCH_HOOK_ENV]: mock.hookCommand },
          stateDir: tempDir,
        });
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const now = yield* DateTime.now;
          const claudeDriver = ProviderDriverKind.make("claudeAgent");
          const claudeInstanceId = ProviderInstanceId.make("claude-default");
          const sourceThreadId = ThreadId.make("thread:cross-fork-source");
          const sourceSessionId = ProviderSessionId.make("psess:claude-source");
          const sourceRunId = RunId.make("run:claude-source-1");
          const sourceProviderThreadId = ProviderThreadId.make("pthread:claude-source-1");

          yield* persistLaunchHookHostConfigDir({
            stateDir: tempDir,
            provider: "claude",
            providerSessionId: String(sourceSessionId),
            hostConfigDir: NodePath.join(tempDir, "claude-cfg"),
            nativeSessionId: "claude-native-123",
          });

          yield* seedThread({
            threadId: sourceThreadId,
            extraEvents: [
              {
                id: yield* idAllocator.allocate.event({ threadId: sourceThreadId }),
                type: "provider-thread.updated",
                threadId: sourceThreadId,
                occurredAt: now,
                payload: {
                  id: sourceProviderThreadId,
                  driver: claudeDriver,
                  providerInstanceId: claudeInstanceId,
                  providerSessionId: sourceSessionId,
                  appThreadId: sourceThreadId,
                  ownerNodeId: null,
                  nativeThreadRef: {
                    driver: claudeDriver,
                    nativeId: "claude-native-123",
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: 1,
                  lastRunOrdinal: 1,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: yield* idAllocator.allocate.event({ threadId: sourceThreadId }),
                type: "run.created",
                threadId: sourceThreadId,
                occurredAt: now,
                payload: {
                  id: sourceRunId,
                  threadId: sourceThreadId,
                  ordinal: 1,
                  userMessageId: MessageId.make("msg:claude-source-1"),
                  providerInstanceId: claudeInstanceId,
                  modelSelection: { instanceId: claudeInstanceId, model: "claude-opus-4-6" },
                  providerThreadId: sourceProviderThreadId,
                  activeAttemptId: null,
                  rootNodeId: null,
                  checkpointId: null,
                  status: "completed",
                  queuePosition: null,
                  contextHandoffId: null,
                  requestedAt: now,
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
          });

          const targetThreadId = ThreadId.make("thread:cross-fork-target");
          const targetSessionId = ProviderSessionId.make("psess:codex-cross-target");
          yield* seedThread({
            threadId: targetThreadId,
            extraEvents: [
              {
                id: yield* idAllocator.allocate.event({ threadId: targetThreadId }),
                type: "context-transfer.created",
                threadId: targetThreadId,
                occurredAt: now,
                payload: {
                  id: ContextTransferId.make("transfer:cross-fork-1"),
                  type: "fork",
                  sourceThreadId,
                  targetThreadId,
                  sourcePoint: { threadId: sourceThreadId, runId: sourceRunId },
                  basePoint: null,
                  sourceProviderInstanceId: claudeInstanceId,
                  targetProviderInstanceId: CODEX_INSTANCE_ID,
                  targetRunId: null,
                  status: "pending",
                  resolution: null,
                  createdBy: "user",
                  error: null,
                  createdAt: now,
                  updatedAt: now,
                  consumedAt: null,
                },
              },
            ],
          });

          yield* manager.open({
            threadId: targetThreadId,
            providerSessionId: targetSessionId,
            modelSelection: CODEX_MODEL,
            runtimePolicy: RUNTIME_POLICY,
          });
          yield* manager.close(targetSessionId);
        }).pipe(Effect.provide(layer));

        const prepares = mock.readLog().filter((e) => e.op === "prepare");
        assert.strictEqual(prepares.length, 1);
        const input = prepares[0]!.input as Record<string, unknown>;
        assert.strictEqual(input.provider, "codex");
        assert.strictEqual(input.resume_id, undefined);
        assert.strictEqual(input.fork_source_dir, undefined);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.live(
    "defers idle rollover while hasPendingBackgroundWork is true and releases once cleared",
    () =>
      Effect.gen(function* () {
        const tempDir = createTempDir("t3-launch-hook-bgwork-");
        const mock = writeMockHookScript(tempDir);
        const pendingBgWork = yield* Ref.make(true);
        const probedPendingBgWork = yield* Deferred.make<void>();
        const queuesBySession = new Map<
          string,
          Queue.Queue<ProviderAdapter.ProviderAdapterEvent>
        >();
        try {
          const layer = makeSessionManagerTestLayer({
            env: { [LAUNCH_HOOK_ENV]: mock.hookCommand },
            stateDir: tempDir,
            hasPendingBackgroundWork: Ref.get(pendingBgWork).pipe(
              Effect.tap((pending) =>
                pending ? Deferred.succeed(probedPendingBgWork, undefined) : Effect.void,
              ),
            ),
            onOpen: ({ providerSessionId, eventQueue }) =>
              Effect.sync(() => {
                queuesBySession.set(String(providerSessionId), eventQueue);
              }),
          });
          yield* Effect.gen(function* () {
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const now = yield* DateTime.now;
            const threadId = ThreadId.make("thread:bgwork");
            const sessionId = ProviderSessionId.make("psess:bgwork");
            yield* seedThread({ threadId });
            yield* manager.open({
              threadId,
              providerSessionId: sessionId,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            yield* waitForCondition(() =>
              mock
                .readLog()
                .some(
                  (e) =>
                    e.op === "watch_in" &&
                    (e.msg as Record<string, unknown>).lease_id === "lease:psess_bgwork",
                ),
            );

            // Push restart_required while idle except for pending background work.
            mock.pushWatchEvent({
              event: "restart_required",
              lease_id: "lease:psess_bgwork",
              lease_epoch: 1,
              reason: "rollover_with_bg",
            });
            yield* Deferred.await(probedPendingBgWork);
            assert.strictEqual(yield* manager.isLive(sessionId), true);

            // Clear pending background work and emit a completion event -> releases immediately.
            yield* Ref.set(pendingBgWork, false);
            const q = queuesBySession.get(String(sessionId))!;
            yield* Queue.offer(q, {
              type: "turn_item.updated",
              driver: CODEX_DRIVER,
              turnItem: {
                id: TurnItemId.make("item:bg-cmd-1"),
                threadId,
                runId: null,
                nodeId: null,
                providerThreadId: ProviderThreadId.make("pthread:bgwork"),
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "command_execution",
                title: "background task",
                input: "echo done",
                status: "completed",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
            yield* waitForCondition(() =>
              mock
                .readLog()
                .some(
                  (e) =>
                    e.op === "release" &&
                    (e.input as Record<string, unknown>).lease_id === "lease:psess_bgwork" &&
                    (e.input as Record<string, unknown>).reason === "credentials_changed",
                ),
            );
            assert.strictEqual(yield* manager.isLive(sessionId), false);
          }).pipe(Effect.provide(layer));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.live("re-arms the deadline timer when a repeat restart_required tightens deadline_at", () =>
    Effect.gen(function* () {
      const tempDir = createTempDir("t3-launch-hook-tighten-");
      const mock = writeMockHookScript(tempDir);
      const queuesBySession = new Map<string, Queue.Queue<ProviderAdapter.ProviderAdapterEvent>>();
      const interrupts: Array<string> = [];
      try {
        const layer = makeSessionManagerTestLayer({
          env: { [LAUNCH_HOOK_ENV]: mock.hookCommand },
          stateDir: tempDir,
          onOpen: ({ providerSessionId, eventQueue }) =>
            Effect.sync(() => {
              queuesBySession.set(String(providerSessionId), eventQueue);
            }),
          onInterrupt: ({ providerTurnId }) =>
            Effect.sync(() => {
              interrupts.push(String(providerTurnId));
            }),
        });
        yield* Effect.gen(function* () {
          const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread:tighten");
          const sessionId = ProviderSessionId.make("psess:tighten");
          const ptId = ProviderThreadId.make("pthread:tighten");
          const providerThread: OrchestrationV2ProviderThread = {
            id: ptId,
            driver: CODEX_DRIVER,
            providerInstanceId: CODEX_INSTANCE_ID,
            providerSessionId: sessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          };
          yield* seedThread({
            threadId,
            extraEvents: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                occurredAt: now,
                payload: providerThread,
              },
            ],
          });
          const runtime = yield* manager.open({
            threadId,
            providerSessionId: sessionId,
            modelSelection: CODEX_MODEL,
            runtimePolicy: RUNTIME_POLICY,
          });
          const appThread = (yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(
            threadId,
            [],
          )).thread;
          yield* runtime.startTurn({
            appThread,
            threadId,
            runId: RunId.make("run:tighten-1"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: "attempt:tighten-1" as never,
            rootNodeId: "node:tighten-1" as never,
            providerThread,
            message: {
              messageId: MessageId.make("msg:tighten-1"),
              text: "long task",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
            modelSelection: CODEX_MODEL,
            runtimePolicy: RUNTIME_POLICY,
          });
          yield* Queue.offer(queuesBySession.get(String(sessionId))!, {
            type: "provider_turn.updated",
            driver: CODEX_DRIVER,
            providerTurn: {
              id: ProviderTurnId.make("pturn:run:tighten-1"),
              providerThreadId: ptId,
              nodeId: NodeId.make("node:tighten-1"),
              runAttemptId: "attempt:tighten-1" as never,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          });
          yield* waitForCondition(() =>
            mock
              .readLog()
              .some(
                (e) =>
                  e.op === "watch_in" &&
                  (e.msg as Record<string, unknown>).lease_id === "lease:psess_tighten",
              ),
          );

          // First event arms a far-future deadline (60s out).
          mock.pushWatchEvent({
            event: "restart_required",
            lease_id: "lease:psess_tighten",
            lease_epoch: 1,
            reason: "initial_far_deadline",
            deadline_at: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 60 })),
          });
          yield* waitForCondition(() =>
            mock
              .readLog()
              .some(
                (e) =>
                  e.op === "watch_out" &&
                  (e.event as Record<string, unknown>).reason === "initial_far_deadline",
              ),
          );
          assert.strictEqual(yield* manager.isLive(sessionId), true);

          // Second event for the same (lease_id, lease_epoch) tightens deadline_at to 80ms.
          mock.pushWatchEvent({
            event: "restart_required",
            lease_id: "lease:psess_tighten",
            lease_epoch: 1,
            reason: "tightened_deadline",
            deadline_at: DateTime.formatIso(
              DateTime.add(yield* DateTime.now, { milliseconds: 80 }),
            ),
          });
          yield* waitForCondition(() =>
            mock
              .readLog()
              .some(
                (e) =>
                  e.op === "release" &&
                  (e.input as Record<string, unknown>).lease_id === "lease:psess_tighten",
              ),
          );
          assert.strictEqual(yield* manager.isLive(sessionId), false);
          assert.include(interrupts, "pturn:run:tighten-1");
        }).pipe(Effect.provide(layer));
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.live(
    "records native_session_id on release and _by_native disk index when ensureThread or forkThread returns nativeThreadRef without provider_thread.updated",
    () =>
      Effect.gen(function* () {
        const tempDir = createTempDir("t3-launch-hook-codex-native-");
        const mock = writeMockHookScript(tempDir);
        const now = yield* DateTime.now;
        const srcThreadId = ThreadId.make("thread:codex-src");
        const srcSessionId = ProviderSessionId.make("psess:codex-src");
        const srcPtId = ProviderThreadId.make("pthread:codex-src");
        const srcNativeId = "codex-native-src-1111";

        const forkThreadId = ThreadId.make("thread:codex-fork");
        const forkSessionId = ProviderSessionId.make("psess:codex-fork");
        const forkPtId = ProviderThreadId.make("pthread:codex-fork");
        const forkNativeId = "codex-native-fork-2222";
        const subagentNativeId = "codex-native-subagent-9999";
        try {
          const layer = makeSessionManagerTestLayer({
            env: { [LAUNCH_HOOK_ENV]: mock.hookCommand },
            stateDir: tempDir,
            onEnsureThread: (ensureInput) =>
              Effect.succeed({
                id: srcPtId,
                driver: CODEX_DRIVER,
                providerInstanceId: CODEX_INSTANCE_ID,
                providerSessionId: srcSessionId,
                appThreadId: ensureInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: CODEX_DRIVER,
                  nativeId: srcNativeId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            onForkThread: (forkInput) =>
              Effect.succeed({
                id: forkInput.ownerNodeId ? ProviderThreadId.make("pthread:subagent") : forkPtId,
                driver: CODEX_DRIVER,
                providerInstanceId: CODEX_INSTANCE_ID,
                providerSessionId: forkSessionId,
                appThreadId: forkInput.targetThreadId,
                ownerNodeId: forkInput.ownerNodeId ?? null,
                nativeThreadRef: {
                  driver: CODEX_DRIVER,
                  nativeId: forkInput.ownerNodeId ? subagentNativeId : forkNativeId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: 1,
                lastRunOrdinal: 1,
                handoffIds: [],
                forkedFrom: { providerThreadId: forkInput.sourceProviderThread.id },
                createdAt: now,
                updatedAt: now,
              }),
          });
          yield* Effect.gen(function* () {
            const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
            yield* seedThread({ threadId: srcThreadId });
            yield* seedThread({ threadId: forkThreadId });

            // 1. New Codex thread via ensureThread (no provider_thread.updated stream event).
            const srcRuntime = yield* manager.open({
              threadId: srcThreadId,
              providerSessionId: srcSessionId,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            const srcProviderThread = yield* srcRuntime.ensureThread({
              threadId: srcThreadId,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            yield* manager.release({
              providerSessionId: srcSessionId,
              reason: "idle_timeout",
            });

            const srcRelease = mock
              .readLog()
              .find(
                (entry) =>
                  entry.op === "release" &&
                  (entry.input as Record<string, unknown>).lease_id === "lease:psess_codex-src",
              );
            assert.isDefined(srcRelease);
            assert.strictEqual(
              (srcRelease!.input as Record<string, unknown>).native_session_id,
              srcNativeId,
            );
            const persistedSrcDir = yield* readLaunchHookHostConfigDirByNativeId({
              stateDir: tempDir,
              provider: "codex",
              nativeSessionId: srcNativeId,
            });
            assert.strictEqual(
              persistedSrcDir,
              NodePath.join(tempDir, "containers", "psess_codex-src"),
            );

            // 2. Forked Codex thread via forkThread (no provider_thread.updated), followed by a
            // subagent fork that must NOT overwrite the root nativeSessionId.
            const forkRuntime = yield* manager.open({
              threadId: forkThreadId,
              providerSessionId: forkSessionId,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            yield* forkRuntime.forkThread({
              targetThreadId: forkThreadId,
              sourceProviderThread: srcProviderThread,
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            yield* forkRuntime.forkThread({
              targetThreadId: forkThreadId,
              sourceProviderThread: srcProviderThread,
              ownerNodeId: NodeId.make("node:subagent-1"),
              modelSelection: CODEX_MODEL,
              runtimePolicy: RUNTIME_POLICY,
            });
            yield* manager.release({
              providerSessionId: forkSessionId,
              reason: "idle_timeout",
            });

            const forkRelease = mock
              .readLog()
              .find(
                (entry) =>
                  entry.op === "release" &&
                  (entry.input as Record<string, unknown>).lease_id === "lease:psess_codex-fork",
              );
            assert.isDefined(forkRelease);
            assert.strictEqual(
              (forkRelease!.input as Record<string, unknown>).native_session_id,
              forkNativeId,
            );
            const persistedForkDir = yield* readLaunchHookHostConfigDirByNativeId({
              stateDir: tempDir,
              provider: "codex",
              nativeSessionId: forkNativeId,
            });
            assert.strictEqual(
              persistedForkDir,
              NodePath.join(tempDir, "containers", "psess_codex-fork"),
            );
            const persistedSubagentDir = yield* readLaunchHookHostConfigDirByNativeId({
              stateDir: tempDir,
              provider: "codex",
              nativeSessionId: subagentNativeId,
            });
            assert.isUndefined(persistedSubagentDir);
          }).pipe(Effect.provide(layer));
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("does not respawn a second watch process during SIGTERM shutdown", () =>
    Effect.gen(function* () {
      const tempDir = createTempDir("t3-launch-hook-watch-sigterm-");
      const mock = writeMockHookScript(tempDir);
      const scope = yield* Scope.make();
      try {
        const listenersBefore = new Set(process.listeners("SIGTERM"));
        const watch = yield* makeLaunchHookWatch({
          hookCommand: (yield* resolveLaunchHookCommand({
            [LAUNCH_HOOK_ENV]: mock.hookCommand,
          }))!,
          env: process.env,
          scope,
          initialBackoffMs: 25,
          maxBackoffMs: 100,
          onRestartRequired: () => Effect.void,
        });
        const addedListeners = process
          .listeners("SIGTERM")
          .filter((listener) => !listenersBefore.has(listener));
        assert.isAbove(addedListeners.length, 0);

        yield* watch.track({
          leaseId: "lease:sigterm-1",
          leaseEpoch: 1,
          provider: "codex",
          hostConfigDir: "/tmp/host-sigterm-1",
        });
        yield* waitForCondition(() => mock.readLog().some((entry) => entry.op === "watch_start"));

        // Simulate process-group SIGTERM: parent listener fires and watch child exits.
        for (const listener of addedListeners) {
          listener("SIGTERM");
        }
        yield* waitForCondition(() => mock.readLog().some((entry) => entry.op === "watch_stop"));
        // Advance virtual clock well past initialBackoffMs so any faulty respawn would fire.
        yield* TestClock.adjust(Duration.millis(500));

        const watchStarts = mock.readLog().filter((entry) => entry.op === "watch_start");
        assert.strictEqual(watchStarts.length, 1);

        yield* Scope.close(scope, Exit.void);
        const remainingListeners = process
          .listeners("SIGTERM")
          .filter((listener) => !listenersBefore.has(listener));
        assert.strictEqual(remainingListeners.length, 0);
      } finally {
        yield* Scope.close(scope, Exit.void);
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("does not respawn watch when its scope closes before shutdown finalizer runs", () =>
    Effect.gen(function* () {
      const tempDir = createTempDir("t3-launch-hook-watch-scope-");
      const mock = writeMockHookScript(tempDir);
      const scope = yield* Scope.make();
      try {
        const watch = yield* makeLaunchHookWatch({
          hookCommand: (yield* resolveLaunchHookCommand({
            [LAUNCH_HOOK_ENV]: mock.hookCommand,
          }))!,
          env: process.env,
          scope,
          initialBackoffMs: 20,
          maxBackoffMs: 100,
          onRestartRequired: () => Effect.void,
        });
        yield* watch.track({
          leaseId: "lease:scope-1",
          leaseEpoch: 1,
          provider: "claude",
          hostConfigDir: "/tmp/host-scope-1",
        });
        yield* waitForCondition(() => mock.readLog().some((entry) => entry.op === "watch_start"));

        yield* Scope.close(scope, Exit.void);
        yield* waitForCondition(() => mock.readLog().some((entry) => entry.op === "watch_stop"));
        yield* TestClock.adjust(Duration.millis(500));

        const watchStarts = mock.readLog().filter((entry) => entry.op === "watch_start");
        assert.strictEqual(watchStarts.length, 1);
      } finally {
        yield* Scope.close(scope, Exit.void);
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );
});

describe("provider startup status probes with external launch hook", () => {
  const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
  const decodeCodexSettings = Schema.decodeSync(CodexSettings);
  const decodeAntigravitySettings = Schema.decodeSync(AntigravitySettings);
  const encodeUtf8 = (text: string) => Stream.succeed(new TextEncoder().encode(text));

  const makeFakeSpawner = (
    handler: (
      command: ChildProcess.StandardCommand,
    ) => Effect.Effect<
      { readonly stdout: string; readonly stderr?: string; readonly exitCode: number },
      PlatformError.PlatformError
    >,
  ) =>
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die("expected standard command");
        }
        return handler(command).pipe(
          Effect.map(({ stdout, stderr = "", exitCode }) =>
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(4242),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
              exitStatus: Effect.succeed({
                _tag: "Exited",
                code: ChildProcessSpawner.ExitCode(exitCode),
              }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: encodeUtf8(stdout),
              stderr: encodeUtf8(stderr),
              all: encodeUtf8(`${stdout}${stderr}`),
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        );
      }),
    );

  it.effect(
    "checkClaudeProviderStatus skips bare auth probe and isolates --version when launch hook is enabled",
    () =>
      Effect.gen(function* () {
        const spawned: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly env: Readonly<Record<string, unknown>> | undefined;
        }> = [];
        let capabilitiesCalls = 0;
        const hookEnv: NodeJS.ProcessEnv = {
          HOME: "/tmp/should-not-touch-home",
          [LAUNCH_HOOK_ENV]: "/usr/local/bin/example-hook",
        };
        const settings = decodeClaudeSettings({
          enabled: true,
          homePath: "/tmp/should-not-use-settings-home",
        });

        const draft = yield* checkClaudeProviderStatus(
          settings,
          () =>
            Effect.sync(() => {
              capabilitiesCalls += 1;
              return undefined;
            }),
          hookEnv,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              makeFakeSpawner((command) => {
                spawned.push({
                  command: command.command,
                  args: command.args.map(String),
                  env: command.options.env,
                });
                return Effect.succeed({ stdout: "2.1.337 (Claude Code)\n", exitCode: 0 });
              }),
            ),
          ),
        );

        assert.strictEqual(capabilitiesCalls, 0);
        assert.strictEqual(spawned.length, 1);
        assert.deepStrictEqual(spawned[0]!.args, ["--version"]);
        const claudeProbeDir = String(spawned[0]!.env?.CLAUDE_CONFIG_DIR ?? "");
        assert.isTrue(
          claudeProbeDir.includes("t3code-launch-hook-probe-claude-") &&
            claudeProbeDir.endsWith(`${NodePath.sep}empty`),
        );
        assert.notStrictEqual(
          claudeProbeDir,
          NodePath.join(NodeOS.tmpdir(), "t3code-launch-hook-probe-claude-empty"),
        );
        assert.strictEqual(draft.installed, true);
        assert.strictEqual(draft.version, "2.1.337");
        assert.strictEqual(draft.status, "ready");
        assert.deepStrictEqual(draft.auth, EXTERNAL_LAUNCH_HOOK_AUTH);
        assert.isAbove(draft.models.length, 0);

        // Workspace snapshot probe must also skip bare Claude capabilities spawn.
        const workspaceSnapshot = yield* probeClaudeWorkspaceSnapshot(
          settings,
          {
            ...draft,
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
          },
          process.cwd(),
          hookEnv,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              makeFakeSpawner(() => Effect.die("must not spawn bare claude workspace probe")),
            ),
          ),
        );
        assert.strictEqual(workspaceSnapshot.slashCommandsPending, false);
      }),
  );

  it.effect(
    "checkCodexProviderStatus skips app-server probe, isolates --version, and reports external-hook auth",
    () =>
      Effect.gen(function* () {
        const spawned: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly env: Readonly<Record<string, unknown>> | undefined;
        }> = [];
        let appServerProbeCalls = 0;
        const hookEnv: NodeJS.ProcessEnv = {
          HOME: "/tmp/should-not-touch-home",
          [LAUNCH_HOOK_ENV]: "/usr/local/bin/example-hook",
        };
        const settings = decodeCodexSettings({
          enabled: true,
          homePath: "/tmp/should-not-use-codex-home",
        });

        const draft = yield* checkCodexProviderStatus(
          settings,
          () => {
            appServerProbeCalls += 1;
            return Effect.die("must not spawn bare codex app-server probe");
          },
          hookEnv,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              makeFakeSpawner((command) => {
                spawned.push({
                  command: command.command,
                  args: command.args.map(String),
                  env: command.options.env,
                });
                return Effect.succeed({ stdout: "codex-cli 0.174.0\n", exitCode: 0 });
              }),
            ),
          ),
        );

        assert.strictEqual(appServerProbeCalls, 0);
        assert.strictEqual(spawned.length, 1);
        assert.deepStrictEqual(spawned[0]!.args, ["--version"]);
        const codexProbeDir = String(spawned[0]!.env?.CODEX_HOME ?? "");
        assert.isTrue(
          codexProbeDir.includes("t3code-launch-hook-probe-codex-") &&
            codexProbeDir.endsWith(`${NodePath.sep}empty`),
        );
        assert.notStrictEqual(
          codexProbeDir,
          NodePath.join(NodeOS.tmpdir(), "t3code-launch-hook-probe-codex-empty"),
        );
        assert.strictEqual(draft.installed, true);
        assert.strictEqual(draft.version, "0.174.0");
        assert.strictEqual(draft.status, "ready");
        assert.deepStrictEqual(draft.auth, EXTERNAL_LAUNCH_HOOK_AUTH);
        assert.strictEqual(draft.modelsIncomplete, true);

        // Missing binary still reports installed: false and error status.
        const missingDraft = yield* checkCodexProviderStatus(
          settings,
          () => Effect.die("must not spawn bare codex app-server probe"),
          hookEnv,
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              makeFakeSpawner(() =>
                Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "ChildProcess",
                    method: "spawn",
                    description: "ENOENT",
                  }),
                ),
              ),
            ),
          ),
        );
        assert.strictEqual(missingDraft.installed, false);
        assert.strictEqual(missingDraft.status, "error");
        assert.strictEqual(missingDraft.auth.status, "unknown");
      }),
  );

  it("launchHookCodexFallbackModels populates compatible catalog models and preserves custom models", () => {
    const hookEnv: NodeJS.ProcessEnv = { [LAUNCH_HOOK_ENV]: "/usr/local/bin/example-hook" };
    const draft = buildServerProvider({
      presentation: { displayName: "Codex" },
      enabled: true,
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      skills: [],
      probe: {
        installed: true,
        version: "0.154.0",
        status: "ready",
        auth: EXTERNAL_LAUNCH_HOOK_AUTH,
      },
    });
    const catalog: ModelCatalog.ProviderCatalog = {
      defaultChatModel: "gpt-6-astra",
      models: [
        {
          slug: "gpt-6-astra",
          name: "GPT-6 Astra",
          status: "current",
          capabilities: null,
          adapter: { codex: { minVersion: "0.153.0" } },
          profileAdapter: undefined,
        },
        {
          slug: "gpt-6-luna",
          name: "GPT-6 Luna",
          status: "current",
          capabilities: null,
          adapter: { codex: { minVersion: "0.155.0" } },
          profileAdapter: undefined,
        },
      ],
    };

    const enriched = launchHookCodexFallbackModels(draft, catalog, ["custom-codex"], hookEnv);
    assert.deepStrictEqual(
      enriched.models.map((m) => m.slug),
      ["gpt-6-astra", "custom-codex"],
    );
    assert.strictEqual(enriched.modelsIncomplete, true);

    // Disabled when launch hook env is unset.
    const unchanged = launchHookCodexFallbackModels(draft, catalog, [], {});
    assert.deepStrictEqual(unchanged.models, []);
  });

  it.effect(
    "makeAntigravityProvider reports ready external-hook-managed auth on startup probe",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const settings = decodeAntigravitySettings({ enabled: true });
          const provider = yield* makeAntigravityProvider(settings, {
            environment: { [LAUNCH_HOOK_ENV]: "/usr/local/bin/example-hook" },
            externalAuth: EXTERNAL_LAUNCH_HOOK_AUTH,
            stampIdentity: (draft) =>
              Effect.succeed({
                ...draft,
                instanceId: ProviderInstanceId.make("antigravity"),
                driver: ProviderDriverKind.make("antigravity"),
              }),
            probe: Effect.succeed({
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
              authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
              agentInfo: {
                name: "antigravity-acp",
                title: "Google Antigravity",
                version: "1.5.24",
              },
            }),
            supportsTextGeneration: Effect.succeed(false),
            auth: { type: "oauth-personal", label: "Google account" },
          });

          const snapshot = yield* provider.snapshot.refresh;
          assert.strictEqual(snapshot.installed, true);
          assert.strictEqual(snapshot.version, "1.5.24");
          assert.strictEqual(snapshot.status, "ready");
          assert.deepStrictEqual(snapshot.auth, EXTERNAL_LAUNCH_HOOK_AUTH);
          assert.strictEqual(snapshot.modelsIncomplete, true);
          assert.isUndefined(snapshot.message);
        }).pipe(
          Effect.provide(
            ProviderHostLive.layer.pipe(
              Layer.provideMerge(
                Layer.mock(BackgroundPolicy.BackgroundPolicy)({
                  shouldRunScopeWork: () => Effect.succeed(false),
                }),
              ),
              Layer.provideMerge(ServerSettings.layerTest()),
              Layer.provideMerge(ServerSecretStore.layer),
              Layer.provide(
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-hook-agy-test-" }).pipe(
                  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "AntigravityDriver skips disk OAuth token probing when launch hook is enabled",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const nodePath = yield* HostProcess.ExecutablePath;
          const root = yield* baseFs.makeTempDirectoryScoped({
            prefix: "t3-launch-hook-agy-account-",
          });
          const fakeHome = path.join(root, "home");
          const workspace = path.join(root, "ws");
          const binDir = path.join(root, "bin");
          const executablePath = path.join(binDir, "agy");
          const tokenPath = path.join(
            fakeHome,
            ".gemini",
            "antigravity-cli",
            ANTIGRAVITY_CLI_TOKEN_FILE,
          );
          const mockAgentPath = yield* path.fromFileUrl(
            new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
          );
          yield* baseFs.makeDirectory(path.dirname(tokenPath), { recursive: true });
          yield* baseFs.makeDirectory(workspace, { recursive: true });
          yield* baseFs.makeDirectory(binDir, { recursive: true });
          yield* baseFs.writeFileString(
            executablePath,
            [
              "#!/bin/sh",
              `export T3_ACP_AGENT_VERSION='1.5.24'`,
              `exec '${nodePath.replaceAll("'", `'"'"'`)}' '${mockAgentPath.replaceAll("'", `'"'"'`)}' "$@"`,
              "",
            ].join("\n"),
          );
          yield* baseFs.chmod(executablePath, 0o755);
          const writeCliToken = (refreshToken: string, email: string) =>
            baseFs.writeFileString(
              tokenPath,
              JSON.stringify({
                token: { refresh_token: refreshToken, access_token: "access-1" },
                id_token_email: email,
              }),
            );
          yield* writeCliToken("refresh-a", "a@example.com");

          const tokenReads: Array<string> = [];
          const spyFs: FileSystem.FileSystem = {
            ...baseFs,
            readFileString: (filePath, encoding) =>
              Effect.suspend(() => {
                if (filePath.endsWith(ANTIGRAVITY_CLI_TOKEN_FILE)) {
                  tokenReads.push(filePath);
                }
                return baseFs.readFileString(filePath, encoding);
              }),
          };

          const cliExecutable: AntigravityInstallation.AntigravityExecutable = {
            executablePath,
            source: "path",
            version: null,
            managedVersionDirectory: null,
          };
          const idleInstallState = {
            driver: ProviderDriverKind.make("antigravity"),
            operationId: null,
            phase: "idle" as const,
            downloadedBytes: 0,
            totalBytes: null,
            version: null,
            installedVersion: null,
            canRemove: false,
            message: null,
          };
          const installationLayer = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
            managedDirectory: root,
            supported: true,
            latestVersion: Effect.succeed(null),
            latestVersionChanges: Stream.empty,
            fetchChannelVersion: Effect.succeed(null),
            state: Effect.succeed(idleInstallState),
            changes: Stream.empty,
            start: Effect.succeed(idleInstallState),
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
            resolve: () => Effect.succeed(cliExecutable),
            acquire: () => Effect.succeed(cliExecutable),
          });

          const instanceId = ProviderInstanceId.make("agy-launch-hook-account-test");
          const instance = yield* AntigravityDriver.create({
            instanceId,
            displayName: "Antigravity launch hook",
            enabled: true,
            config: AntigravityDriver.defaultConfig(),
            environment: [
              { name: "HOME", value: fakeHome, sensitive: false },
              { name: "T3_ACP_ANTIGRAVITY", value: "1", sensitive: false },
            ],
          }).pipe(
            Effect.provide(installationLayer),
            Effect.provideService(HostProcess.Environment, {
              ...process.env,
              [LAUNCH_HOOK_ENV]: "/usr/local/bin/example-hook",
            }),
            Effect.provideService(FileSystem.FileSystem, spyFs),
          );

          const session = yield* instance.orchestrationAdapter.openSession({
            threadId: ThreadId.make("thread-launch-hook-agy-no-token-probe"),
            providerSessionId: ProviderSessionId.make("psess-launch-hook-agy-no-token-probe"),
            modelSelection: { instanceId, model: "gemini-test-low" },
            runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            }),
          });

          yield* writeCliToken("refresh-b", "b@example.com");
          assert.strictEqual(yield* session.accountChanged!, false);
          assert.deepStrictEqual(tokenReads, []);
        }).pipe(
          Effect.provide(
            ProviderHostLive.layer.pipe(
              Layer.provideMerge(ServerSecretStore.layer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-launch-hook-agy-driver-",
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
                ),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "acquireEphemeralLaunchHookSession prepares ephemeral call-lane lease and releases on scope exit",
    () =>
      Effect.gen(function* () {
        const dir = createTempDir("t3-lh-ephemeral-");
        try {
          const mock = writeMockHookScript(dir);
          const env: NodeJS.ProcessEnv = { ...process.env, [LAUNCH_HOOK_ENV]: mock.hookCommand };

          const prepared = yield* Effect.scoped(
            acquireEphemeralLaunchHookSession({
              provider: "agy",
              cwd: dir,
              env,
              model: "gemini-pro",
            }),
          );
          assert.isDefined(prepared);
          assert.strictEqual(prepared.provider, "agy");

          const logAfterSuccess = mock.readLog();
          const prepareEntry = logAfterSuccess.find((entry) => entry.op === "prepare") as
            | { readonly input: Record<string, unknown> }
            | undefined;
          const releaseEntry = logAfterSuccess.find((entry) => entry.op === "release") as
            | { readonly input: Record<string, unknown> }
            | undefined;
          assert.isDefined(prepareEntry);
          assert.strictEqual(prepareEntry.input.ephemeral, true);
          assert.strictEqual(prepareEntry.input.lane, "call");
          assert.strictEqual(prepareEntry.input.model, "gemini-pro");
          assert.strictEqual(prepareEntry.input.provider, "agy");
          assert.strictEqual(prepareEntry.input.command_kind, "acp");
          assert.isDefined(releaseEntry);
          assert.strictEqual(releaseEntry.input.lease_id, prepared.leaseId);
          assert.strictEqual(releaseEntry.input.reason, "normal");

          // Scope failure releases with reason: "error".
          const failedExit = yield* Effect.exit(
            Effect.scoped(
              Effect.gen(function* () {
                yield* acquireEphemeralLaunchHookSession({
                  provider: "codex",
                  cwd: dir,
                  env,
                });
                return yield* Effect.fail("probe-failed");
              }),
            ),
          );
          assert.isTrue(Exit.isFailure(failedExit));
          const releases = mock.readLog().filter((entry) => entry.op === "release");
          assert.strictEqual(releases.length, 2);
          const prepares = mock.readLog().filter((entry) => entry.op === "prepare");
          assert.strictEqual(prepares.length, 2);
          const secondPrepareInput = prepares[1]!.input as Record<string, unknown>;
          assert.strictEqual(secondPrepareInput.provider, "codex");
          assert.isFalse("command_kind" in secondPrepareInput);
          const secondReleaseInput = releases[1]!.input as Record<string, unknown>;
          assert.strictEqual(secondReleaseInput.reason, "error");
        } finally {
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "makeAntigravityProvider preserves version, slashCommands, and modelsIncomplete under EXTERNAL_LAUNCH_HOOK_AUTH until session discovery",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const settings = decodeAntigravitySettings({ enabled: true });
          const rememberedSlashCommands = [
            { name: "plan", description: "Create a plan" },
            { name: "goal", description: "Set a goal" },
          ] as const;
          const provider = yield* makeAntigravityProvider(settings, {
            environment: { [LAUNCH_HOOK_ENV]: "/usr/local/bin/example-hook" },
            externalAuth: EXTERNAL_LAUNCH_HOOK_AUTH,
            rememberedMetadata: {
              version: "1.5.24",
              slashCommands: rememberedSlashCommands,
            },
            stampIdentity: (draft) =>
              Effect.succeed({
                ...draft,
                instanceId: ProviderInstanceId.make("antigravity"),
                driver: ProviderDriverKind.make("antigravity"),
              }),
            probe: Effect.succeed({
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
              authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
              agentInfo: {
                name: "antigravity-acp",
                title: "Google Antigravity",
                version: "unknown",
              },
            }),
            supportsTextGeneration: Effect.succeed(false),
            auth: { type: "oauth-personal", label: "Google account" },
          });

          const probed = yield* provider.snapshot.refresh;
          assert.strictEqual(probed.status, "ready");
          assert.strictEqual(probed.version, "1.5.24");
          assert.deepStrictEqual(probed.slashCommands, rememberedSlashCommands);
          assert.strictEqual(probed.modelsIncomplete, true);

          yield* provider.onSessionStarted({
            sessionId: "sess-1",
            initializeResult: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true },
              authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
              agentInfo: {
                name: "antigravity-acp",
                title: "Google Antigravity",
                version: "1.5.25",
              },
            },
            sessionSetupResult: {
              sessionId: "sess-1",
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "gemini-test-model",
                  options: [{ value: "gemini-test-model", name: "Gemini Test Model" }],
                },
              ],
            },
            modelConfigId: "model",
          });

          const discovered = yield* provider.snapshot.getSnapshot;
          assert.strictEqual(discovered.version, "1.5.25");
          assert.deepStrictEqual(discovered.slashCommands, rememberedSlashCommands);
          assert.deepStrictEqual(
            discovered.models.map((m) => m.slug),
            ["gemini-test-model"],
          );
          assert.isUndefined(discovered.modelsIncomplete);

          // Subsequent health checks keep models and stay authoritative (modelsIncomplete undefined).
          const rechecked = yield* provider.snapshot.refresh;
          assert.strictEqual(rechecked.version, "1.5.25");
          assert.isUndefined(rechecked.modelsIncomplete);
          assert.deepStrictEqual(
            rechecked.models.map((m) => m.slug),
            ["gemini-test-model"],
          );
        }).pipe(
          Effect.provide(
            ProviderHostLive.layer.pipe(
              Layer.provideMerge(
                Layer.mock(BackgroundPolicy.BackgroundPolicy)({
                  shouldRunScopeWork: () => Effect.succeed(false),
                }),
              ),
              Layer.provideMerge(ServerSettings.layerTest()),
              Layer.provideMerge(ServerSecretStore.layer),
              Layer.provide(
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-lh-agy-meta-test-" }).pipe(
                  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "checkCodexProviderStatus probes live models via ephemeral launch-hook session and falls back on failure",
    () =>
      Effect.gen(function* () {
        const dir = createTempDir("t3-lh-codex-probe-");
        try {
          const mock = writeMockHookScript(dir);
          const hookEnv: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: "/tmp/should-not-touch-home",
            [LAUNCH_HOOK_ENV]: mock.hookCommand,
          };
          const settings = decodeCodexSettings({
            enabled: true,
            homePath: "/tmp/should-not-use-codex-home",
          });
          const observedSessions: Array<LaunchHookPreparedSession | undefined> = [];

          const liveDraft = yield* checkCodexProviderStatus(
            settings,
            () =>
              Effect.gen(function* () {
                const session = yield* LaunchHookSessionContext;
                observedSessions.push(session);
                return {
                  account: {
                    account: { type: "chatgpt", email: "pool@example.com", planType: "pro" },
                    requiresOpenaiAuth: true,
                  },
                  version: "0.174.1",
                  models: [
                    {
                      slug: "gpt-6-live",
                      name: "GPT-6 Live",
                      isCustom: false,
                      isDefault: true,
                      capabilities: null,
                    },
                  ],
                  skills: [],
                };
              }),
            hookEnv,
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                makeFakeSpawner(() =>
                  Effect.succeed({ stdout: "codex-cli 0.174.0\n", exitCode: 0 }),
                ),
              ),
            ),
          );

          assert.strictEqual(observedSessions.length, 1);
          assert.isDefined(observedSessions[0]);
          assert.strictEqual(observedSessions[0].provider, "codex");
          assert.strictEqual(liveDraft.status, "ready");
          assert.strictEqual(liveDraft.version, "0.174.1");
          assert.deepStrictEqual(liveDraft.auth, EXTERNAL_LAUNCH_HOOK_AUTH);
          assert.isUndefined(liveDraft.modelsIncomplete);
          assert.deepStrictEqual(
            liveDraft.models.map((m) => m.slug),
            ["gpt-6-live"],
          );

          const logAfterLive = mock.readLog();
          const prepareEntry = logAfterLive.find((entry) => entry.op === "prepare") as
            | { readonly input: Record<string, unknown> }
            | undefined;
          const releaseEntry = logAfterLive.find((entry) => entry.op === "release") as
            | { readonly input: Record<string, unknown> }
            | undefined;
          assert.isDefined(prepareEntry);
          assert.strictEqual(prepareEntry.input.ephemeral, true);
          assert.strictEqual(prepareEntry.input.lane, "call");
          assert.strictEqual(prepareEntry.input.provider, "codex");
          assert.isDefined(releaseEntry);
          assert.strictEqual(releaseEntry.input.reason, "normal");

          // When the live probe returns empty models, fall back with modelsIncomplete: true.
          const emptyModelsDraft = yield* checkCodexProviderStatus(
            settings,
            () =>
              Effect.succeed({
                account: { account: null, requiresOpenaiAuth: true },
                version: "0.174.1",
                models: [],
                skills: [],
              }),
            hookEnv,
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                makeFakeSpawner(() =>
                  Effect.succeed({ stdout: "codex-cli 0.174.0\n", exitCode: 0 }),
                ),
              ),
            ),
          );
          assert.strictEqual(emptyModelsDraft.status, "ready");
          assert.deepStrictEqual(emptyModelsDraft.auth, EXTERNAL_LAUNCH_HOOK_AUTH);
          assert.strictEqual(emptyModelsDraft.modelsIncomplete, true);
          assert.deepStrictEqual(emptyModelsDraft.models, []);

          // When prepare fails (no_available_account), never call probe and return modelsIncomplete: true.
          mock.setMode({ noAvailableAccount: true });
          let probeCalledOnPrepareFailure = false;
          const fallbackDraft = yield* checkCodexProviderStatus(
            settings,
            () =>
              Effect.sync(() => {
                probeCalledOnPrepareFailure = true;
                return {
                  account: { account: null, requiresOpenaiAuth: false },
                  version: "0.174.1",
                  models: [],
                  skills: [],
                };
              }),
            hookEnv,
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                NodeServices.layer,
                makeFakeSpawner(() =>
                  Effect.succeed({ stdout: "codex-cli 0.174.0\n", exitCode: 0 }),
                ),
              ),
            ),
          );
          assert.strictEqual(probeCalledOnPrepareFailure, false);
          assert.strictEqual(fallbackDraft.status, "ready");
          assert.strictEqual(fallbackDraft.modelsIncomplete, true);
          assert.deepStrictEqual(fallbackDraft.auth, EXTERNAL_LAUNCH_HOOK_AUTH);
        } finally {
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "AntigravityDriver runs ephemeral launch-hook refreshModels and auto-refreshes on startup only without cached models",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const config = yield* ServerConfig.ServerConfig;
          const nodePath = yield* HostProcess.ExecutablePath;
          const root = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-lh-agy-refresh-",
          });
          const mockDir = path.join(root, "hook");
          yield* fs.makeDirectory(mockDir, { recursive: true });
          const mock = writeMockHookScript(mockDir);
          mock.setMode({ omitMounts: true });

          const fakeHome = path.join(root, "home");
          const binDir = path.join(root, "bin");
          const executablePath = path.join(binDir, "agy");
          const mockAgentPath = yield* path.fromFileUrl(
            new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
          );
          yield* fs.makeDirectory(fakeHome, { recursive: true });
          yield* fs.makeDirectory(binDir, { recursive: true });
          yield* fs.writeFileString(
            executablePath,
            [
              "#!/bin/sh",
              `export T3_ACP_AGENT_VERSION='1.5.24'`,
              `exec '${nodePath.replaceAll("'", `'"'"'`)}' '${mockAgentPath.replaceAll("'", `'"'"'`)}' "$@"`,
              "",
            ].join("\n"),
          );
          yield* fs.chmod(executablePath, 0o755);

          const cliExecutable: AntigravityInstallation.AntigravityExecutable = {
            executablePath,
            source: "path",
            version: null,
            managedVersionDirectory: null,
          };
          const idleInstallState = {
            driver: ProviderDriverKind.make("antigravity"),
            operationId: null,
            phase: "idle" as const,
            downloadedBytes: 0,
            totalBytes: null,
            version: null,
            installedVersion: null,
            canRemove: false,
            message: null,
          };
          const installationLayer = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
            managedDirectory: root,
            supported: true,
            latestVersion: Effect.succeed(null),
            latestVersionChanges: Stream.empty,
            fetchChannelVersion: Effect.succeed(null),
            state: Effect.succeed(idleInstallState),
            changes: Stream.empty,
            start: Effect.succeed(idleInstallState),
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
            resolve: () => Effect.succeed(cliExecutable),
            acquire: () => Effect.succeed(cliExecutable),
          });

          // Case 1: No cached models -> startup auto-triggers one background ephemeral refreshModels.
          const coldInstanceId = ProviderInstanceId.make("agy-lh-cold-startup");
          const coldInstance = yield* AntigravityDriver.create({
            instanceId: coldInstanceId,
            displayName: "Antigravity cold launch hook",
            enabled: true,
            config: AntigravityDriver.defaultConfig(),
            environment: [
              { name: "HOME", value: fakeHome, sensitive: false },
              { name: "T3_ACP_ANTIGRAVITY", value: "1", sensitive: false },
            ],
          }).pipe(
            Effect.provide(installationLayer),
            Effect.provideService(HostProcess.Environment, {
              ...process.env,
              [LAUNCH_HOOK_ENV]: mock.hookCommand,
            }),
          );

          yield* waitForCondition(
            () => mock.readLog().some((entry) => entry.op === "release"),
            15_000,
          );

          const coldSnapshot = yield* coldInstance.snapshot.getSnapshot;
          assert.isAbove(coldSnapshot.models.length, 0);
          assert.strictEqual(coldSnapshot.version, "1.5.24");
          assert.isUndefined(coldSnapshot.modelsIncomplete);
          assert.deepStrictEqual(coldSnapshot.auth, EXTERNAL_LAUNCH_HOOK_AUTH);
          const coldLog = mock.readLog();
          const coldPrepares = coldLog.filter((entry) => entry.op === "prepare");
          assert.strictEqual(coldPrepares.length, 1);
          const coldPrepareInput = coldPrepares[0]!.input as Record<string, unknown>;
          assert.strictEqual(coldPrepareInput.ephemeral, true);
          assert.strictEqual(coldPrepareInput.lane, "call");
          assert.strictEqual(coldPrepareInput.provider, "agy");
          assert.strictEqual(coldPrepareInput.command_kind, "acp");

          // Case 2: Cached status with EXTERNAL_LAUNCH_HOOK_AUTH + models -> preserves version &
          // slashCommands and skips startup background refreshModels.
          const warmInstanceId = ProviderInstanceId.make("agy-lh-warm-startup");
          const warmCachePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: warmInstanceId,
          });
          const cachedCommands = [{ name: "plan", description: "Create a plan" }] as const;
          yield* writeProviderStatusCache({
            filePath: warmCachePath,
            provider: {
              instanceId: warmInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              status: "ready",
              enabled: true,
              installed: true,
              auth: EXTERNAL_LAUNCH_HOOK_AUTH,
              checkedAt: "2026-10-30T00:00:00.000Z",
              version: "1.5.24",
              models: [
                {
                  slug: "gemini-cached",
                  name: "Gemini Cached",
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: cachedCommands,
              skills: [],
            },
          });

          const warmInstance = yield* AntigravityDriver.create({
            instanceId: warmInstanceId,
            displayName: "Antigravity warm launch hook",
            enabled: true,
            config: AntigravityDriver.defaultConfig(),
            environment: [
              { name: "HOME", value: fakeHome, sensitive: false },
              { name: "T3_ACP_ANTIGRAVITY", value: "1", sensitive: false },
            ],
          }).pipe(
            Effect.provide(installationLayer),
            Effect.provideService(HostProcess.Environment, {
              ...process.env,
              [LAUNCH_HOOK_ENV]: mock.hookCommand,
            }),
          );

          const warmSnapshot = yield* warmInstance.snapshot.refresh;
          assert.strictEqual(warmSnapshot.version, "1.5.24");
          assert.deepStrictEqual(warmSnapshot.slashCommands, cachedCommands);
          assert.strictEqual(warmSnapshot.modelsIncomplete, true);
          // No second prepare happened on warm startup.
          assert.strictEqual(mock.readLog().filter((entry) => entry.op === "prepare").length, 1);

          // Explicit refreshModels fails cleanly when prepare is denied without spawning agy or
          // wiping EXTERNAL_LAUNCH_HOOK_AUTH.
          mock.setMode({ omitMounts: true, noAvailableAccount: true });
          const deniedExit = yield* Effect.exit(warmInstance.refreshModels!());
          assert.isTrue(Exit.isFailure(deniedExit));
          const afterDenied = yield* warmInstance.snapshot.getSnapshot;
          assert.deepStrictEqual(afterDenied.auth, EXTERNAL_LAUNCH_HOOK_AUTH);
          assert.strictEqual(afterDenied.modelsIncomplete, true);

          // Driver-wired textGeneration also routes through the launch hook when enabled.
          const deniedTextGen = yield* Effect.flip(
            warmInstance.textGeneration.generateThreadTitle({
              cwd: root,
              message: "Check driver-wired Antigravity textGeneration launch hook",
              modelSelection: {
                instanceId: warmInstanceId,
                model: "gemini-cached",
              },
            }),
          );
          assert.strictEqual(deniedTextGen._tag, "TextGenerationError");
          assert.include(deniedTextGen.detail, "No available agy account");
        }).pipe(
          Effect.provide(
            ProviderHostLive.layer.pipe(
              Layer.provideMerge(ServerSecretStore.layer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-lh-agy-refresh-cfg-",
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
                ),
              ),
            ),
          ),
        ),
      ),
  );

  it.effect(
    "withCodexAppServerClient applies launch-hook mounts with bwrap and direct mounts: [] with CODEX_HOME",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const spawned: Array<{
            readonly command: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, unknown>> | undefined;
            readonly extendEnv: unknown;
            readonly shell: unknown;
          }> = [];
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (command._tag !== "StandardCommand") {
                return yield* Effect.die("expected StandardCommand");
              }
              spawned.push({
                command: command.command,
                args: command.args.map(String),
                env: command.options.env,
                extendEnv: command.options.extendEnv,
                shell: command.options.shell,
              });
              const output = yield* Queue.unbounded<Uint8Array, Cause.Done>();
              const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
              const stop = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
                Effect.andThen(Queue.end(output)),
                Effect.asVoid,
              );
              const respond = (id: unknown, result: unknown) =>
                Queue.offer(
                  output,
                  new TextEncoder().encode(`${JSON.stringify({ id, result })}\n`),
                );
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(900_123_456),
                exitCode: Deferred.await(exited),
                exitStatus: Effect.map(Deferred.await(exited), (code) => ({
                  _tag: "Exited",
                  code,
                })),
                isRunning: Effect.map(Deferred.isDone(exited), (done) => !done),
                kill: () => stop,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.forEach((chunk: string | Uint8Array) =>
                  Effect.forEach(
                    (typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
                      .split("\n")
                      .filter(Boolean),
                    (line) => {
                      const frame = JSON.parse(line) as {
                        readonly id?: number;
                        readonly method: string;
                      };
                      if (frame.id === undefined) return Effect.void;
                      if (frame.method === "initialize") {
                        return respond(frame.id, {
                          codexHome: "/home/user/.codex",
                          platformFamily: "unix",
                          platformOs: "linux",
                          userAgent: "codex/0.174.0",
                        });
                      }
                      return respond(frame.id, {});
                    },
                    { discard: true },
                  ),
                ),
                stdout: Stream.fromQueue(output),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            }),
          );

          // Case 1: mounts non-empty -> wraps with bwrap and suppresses CODEX_HOME.
          yield* withCodexAppServerClient({
            binaryPath: "codex",
            homePath: "/should-be-ignored/.codex",
            cwd: "/tmp/workspace",
            environment: { CODEX_HOME: "/should-also-be-stripped/.codex" },
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(LaunchHookSessionContext, {
              sessionId: "ephemeral-codex-1",
              provider: "codex",
              leaseId: "lease-codex-1",
              leaseEpoch: 1,
              hostConfigDir: "/tmp/leases/codex-1",
              mounts: [{ src: "/tmp/leases/codex-1", dst: "/home/user/.codex", rw: true }],
              env: { HOOK_CODEX_TAG: "active" },
              extraArgs: ["--profile", "hooked"],
            }),
          );

          // Case 2: mounts: [] -> spawns codex directly without bwrap and applies hook CODEX_HOME.
          yield* withCodexAppServerClient({
            binaryPath: "codex",
            homePath: "/should-be-ignored/.codex",
            cwd: "/tmp/workspace",
            environment: { CODEX_HOME: "/should-also-be-stripped/.codex" },
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(LaunchHookSessionContext, {
              sessionId: "ephemeral-codex-2",
              provider: "codex",
              leaseId: "lease-codex-2",
              leaseEpoch: 1,
              hostConfigDir: "/tmp/leases/codex-2",
              mounts: [],
              env: { CODEX_HOME: "/tmp/leases/codex-2", HOOK_CODEX_TAG: "direct" },
              extraArgs: [],
            }),
          );

          assert.strictEqual(spawned.length, 2);
          assert.strictEqual(spawned[0]!.command, "bwrap");
          assert.deepStrictEqual(spawned[0]!.args, [
            "--dev-bind",
            "/",
            "/",
            "--bind",
            "/tmp/leases/codex-1",
            "/home/user/.codex",
            "--die-with-parent",
            "--",
            "codex",
            "app-server",
            "-c",
            "thread_unload_delay_secs=0",
            "--profile",
            "hooked",
          ]);
          assert.isUndefined(spawned[0]!.env?.CODEX_HOME);
          assert.strictEqual(spawned[0]!.env?.HOOK_CODEX_TAG, "active");
          assert.strictEqual(spawned[0]!.extendEnv, false);
          assert.strictEqual(spawned[0]!.shell, false);

          assert.strictEqual(spawned[1]!.command, "codex");
          assert.deepStrictEqual(spawned[1]!.args, [
            "app-server",
            "-c",
            "thread_unload_delay_secs=0",
          ]);
          assert.strictEqual(spawned[1]!.env?.CODEX_HOME, "/tmp/leases/codex-2");
          assert.strictEqual(spawned[1]!.env?.HOOK_CODEX_TAG, "direct");
          assert.strictEqual(spawned[1]!.extendEnv, false);
        }),
      ),
  );

  it.effect(
    "withOptionalEphemeralLaunchHookSession falls back directly when unset and finalizes inner scope before release when set",
    () =>
      Effect.gen(function* () {
        const dir = createTempDir("t3-lh-opt-ephemeral-");
        try {
          const mock = writeMockHookScript(dir);
          const hostEnv = yield* HostProcess.Environment;
          const events: Array<string> = [];

          // Unset env: runs directly with undefined session and never calls hook.
          const directResult = yield* withOptionalEphemeralLaunchHookSession({
            provider: "claude",
            cwd: dir,
            env: { PATH: hostEnv.PATH },
            mapHookError: (error) => error.message,
            run: (session) =>
              Effect.gen(function* () {
                const ctx = yield* LaunchHookSessionContext;
                assert.isUndefined(session);
                assert.isUndefined(ctx);
                return "direct-ok";
              }),
          });
          assert.strictEqual(directResult, "direct-ok");
          assert.strictEqual(mock.readLog().length, 0);

          // Set via AGENT_LAUNCH_HOOK: acquires call-lane lease, closes inner finalizer before release.
          const hookedResult = yield* withOptionalEphemeralLaunchHookSession({
            provider: "claude",
            cwd: dir,
            env: { ...process.env, [AGENT_LAUNCH_HOOK_ENV]: mock.hookCommand },
            model: "claude-sonnet-4-6",
            mapHookError: (error) => error.message,
            run: (session) =>
              Effect.gen(function* () {
                const ctx = yield* LaunchHookSessionContext;
                assert.isDefined(session);
                assert.strictEqual(ctx, session);
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    const releaseCount = mock
                      .readLog()
                      .filter((entry) => entry.op === "release").length;
                    events.push(`inner-finalizer:releases=${releaseCount}`);
                  }),
                );
                return "hooked-ok";
              }),
          });
          assert.strictEqual(hookedResult, "hooked-ok");
          assert.deepStrictEqual(events, ["inner-finalizer:releases=0"]);
          const log = mock.readLog();
          const prepareEntry = log.find((entry) => entry.op === "prepare") as {
            readonly input: Record<string, unknown>;
          };
          const releaseEntry = log.find((entry) => entry.op === "release") as {
            readonly input: Record<string, unknown>;
          };
          assert.strictEqual(prepareEntry.input.lane, "call");
          assert.strictEqual(prepareEntry.input.ephemeral, true);
          assert.strictEqual(prepareEntry.input.model, "claude-sonnet-4-6");
          assert.strictEqual(releaseEntry.input.reason, "normal");
        } finally {
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "makeClaudeTextGeneration routes through ephemeral call-lane launch hook when configured and falls back directly when unset",
    () =>
      Effect.gen(function* () {
        const dir = createTempDir("t3-lh-claude-textgen-");
        try {
          const mock = writeMockHookScript(dir);
          const spawned: Array<{
            readonly command: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, unknown>> | undefined;
            readonly extendEnv: unknown;
            readonly shell: unknown;
          }> = [];
          let nextExitCode = 0;
          let nextStdout = JSON.stringify({ structured_output: { title: "Hooked Claude title" } });
          let nextStderr = "";
          const spawner = makeFakeSpawner((command) => {
            spawned.push({
              command: command.command,
              args: command.args.map(String),
              env: command.options.env,
              extendEnv: command.options.extendEnv,
              shell: command.options.shell,
            });
            return Effect.succeed({
              stdout: nextStdout,
              stderr: nextStderr,
              exitCode: nextExitCode,
            });
          });
          const testLayer = ServerConfig.layerTest(dir, {
            prefix: "t3-lh-claude-tg-cfg-",
          }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, spawner)));

          const settings = decodeClaudeSettings({
            binaryPath: "/usr/local/bin/claude",
            homePath: "/tmp/should-be-overridden-by-hook",
          });
          const titleInput = {
            cwd: dir,
            message: "Wire text generation through launch hook",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            },
          };

          // 1. Configured via AGENT_LAUNCH_HOOK -> bwrap mounts, hook env, call lane, normal release.
          yield* Effect.gen(function* () {
            const hostEnv = yield* HostProcess.Environment;
            const hookedGen = yield* makeClaudeTextGeneration(settings, {
              PATH: hostEnv.PATH,
              [AGENT_LAUNCH_HOOK_ENV]: mock.hookCommand,
            });
            const title = yield* hookedGen.generateThreadTitle(titleInput);
            assert.strictEqual(title.title, "Hooked Claude title");
            assert.strictEqual(spawned.length, 1);
            assert.strictEqual(spawned[0]!.command, "bwrap");
            assert.include(spawned[0]!.args, "--bind");
            assert.include(spawned[0]!.args, "/usr/local/bin/claude");
            assert.strictEqual(spawned[0]!.extendEnv, false);
            assert.strictEqual(spawned[0]!.shell, false);
            assert.isDefined(spawned[0]!.env?.HOOK_TEST_LEASE);

            const log1 = mock.readLog();
            const prepare1 = log1.find((entry) => entry.op === "prepare") as {
              readonly input: Record<string, unknown>;
            };
            const release1 = log1.find((entry) => entry.op === "release") as {
              readonly input: Record<string, unknown>;
            };
            assert.strictEqual(prepare1.input.provider, "claude");
            assert.strictEqual(prepare1.input.lane, "call");
            assert.strictEqual(prepare1.input.ephemeral, true);
            assert.strictEqual(prepare1.input.model, "claude-sonnet-4-6");
            assert.strictEqual(release1.input.reason, "normal");

            // 2. CLI failure -> releases lease with reason: "error" and returns TextGenerationError.
            nextExitCode = 1;
            nextStdout = "";
            nextStderr = "simulated claude failure";
            const failedExit = yield* Effect.exit(hookedGen.generateThreadTitle(titleInput));
            assert.isTrue(Exit.isFailure(failedExit));
            const releasesAfterFail = mock.readLog().filter((entry) => entry.op === "release");
            assert.strictEqual(releasesAfterFail.length, 2);
            assert.strictEqual(
              (releasesAfterFail[1]!.input as Record<string, unknown>).reason,
              "error",
            );

            // 3. Hook prepare denied -> fails with TextGenerationError and does not spawn claude.
            mock.setMode({ noAvailableAccount: true, retryAfterSeconds: 30 });
            const countBeforeDenied = spawned.length;
            const deniedErr = yield* Effect.flip(hookedGen.generateThreadTitle(titleInput));
            assert.strictEqual(deniedErr._tag, "TextGenerationError");
            assert.include(deniedErr.detail, "No available claude account");
            assert.strictEqual(spawned.length, countBeforeDenied);

            // 4. Unset hook env -> direct CLI spawn without calling hook.
            nextExitCode = 0;
            nextStdout = JSON.stringify({ structured_output: { title: "Direct Claude title" } });
            nextStderr = "";
            const logCountBeforeDirect = mock.readLog().length;
            const directGen = yield* makeClaudeTextGeneration(settings, {
              PATH: hostEnv.PATH,
            });
            const directTitle = yield* directGen.generateThreadTitle(titleInput);
            assert.strictEqual(directTitle.title, "Direct Claude title");
            assert.strictEqual(mock.readLog().length, logCountBeforeDirect);
            assert.strictEqual(spawned.at(-1)!.command, "/usr/local/bin/claude");
          }).pipe(Effect.provide(testLayer));
        } finally {
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "makeCodexTextGeneration routes through ephemeral call-lane launch hook when configured, skips managed runtime, and falls back directly when unset",
    () =>
      Effect.gen(function* () {
        const dir = createTempDir("t3-lh-codex-textgen-");
        try {
          const mock = writeMockHookScript(dir);
          mock.setMode({ extraArgs: ["-c", "hook_extra=true"] });
          const spawned: Array<{
            readonly command: string;
            readonly args: ReadonlyArray<string>;
            readonly env: Readonly<Record<string, unknown>> | undefined;
            readonly extendEnv: unknown;
            readonly shell: unknown;
          }> = [];
          let execExitCode = 0;
          let execOutput = JSON.stringify({ title: "Hooked Codex title" });
          const spawner = makeFakeSpawner((command) => {
            const args = command.args.map(String);
            spawned.push({
              command: command.command,
              args,
              env: command.options.env,
              extendEnv: command.options.extendEnv,
              shell: command.options.shell,
            });
            const isMcpList = args.includes("mcp") && args.includes("list");
            if (isMcpList) {
              return Effect.succeed({ stdout: "[]\n", stderr: "", exitCode: 0 });
            }
            const outFlagIndex = args.indexOf("--output-last-message");
            const outPath = outFlagIndex >= 0 ? args[outFlagIndex + 1] : undefined;
            if (execExitCode === 0 && outPath) {
              NodeFS.writeFileSync(outPath, `${execOutput}\n`, "utf8");
            }
            return Effect.succeed({
              stdout: "",
              stderr: execExitCode === 0 ? "" : "simulated codex exec failure",
              exitCode: execExitCode,
            });
          });
          const testLayer = ServerConfig.layerTest(dir, {
            prefix: "t3-lh-codex-tg-cfg-",
          }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, spawner)));

          const settings = decodeCodexSettings({
            binaryPath: "/usr/local/bin/codex",
            homePath: "/tmp/should-be-suppressed-by-hook",
          });
          const titleInput = {
            cwd: dir,
            message: "Wire codex text generation through launch hook",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5-codex",
            },
          };

          const hostEnv = yield* HostProcess.Environment;

          // 1. Configured via T3CODE_LAUNCH_HOOK -> wraps both mcp list and exec via bwrap,
          // suppresses CODEX_HOME, places extraArgs before trailing "-", releases normally.
          const hookedGen = yield* makeCodexTextGeneration(settings, {
            PATH: hostEnv.PATH,
            CODEX_HOME: "/tmp/ambient-codex-home",
            [LAUNCH_HOOK_ENV]: mock.hookCommand,
          }).pipe(Effect.provide(testLayer));
          const title = yield* hookedGen.generateThreadTitle(titleInput);
          assert.strictEqual(title.title, "Hooked Codex title");
          assert.strictEqual(spawned.length, 2);
          const mcpSpawn = spawned[0]!;
          const execSpawn = spawned[1]!;
          assert.strictEqual(mcpSpawn.command, "bwrap");
          assert.isUndefined(mcpSpawn.env?.CODEX_HOME);
          assert.strictEqual(mcpSpawn.extendEnv, false);
          assert.strictEqual(mcpSpawn.shell, false);
          assert.strictEqual(execSpawn.command, "bwrap");
          assert.isUndefined(execSpawn.env?.CODEX_HOME);
          assert.isDefined(execSpawn.env?.HOOK_TEST_LEASE);
          assert.strictEqual(execSpawn.extendEnv, false);
          assert.strictEqual(execSpawn.shell, false);
          assert.strictEqual(execSpawn.args.at(-1), "-");
          assert.strictEqual(execSpawn.args.at(-3), "-c");
          assert.strictEqual(execSpawn.args.at(-2), "hook_extra=true");

          const log1 = mock.readLog();
          const prepare1 = log1.find((entry) => entry.op === "prepare") as {
            readonly input: Record<string, unknown>;
          };
          const release1 = log1.find((entry) => entry.op === "release") as {
            readonly input: Record<string, unknown>;
          };
          assert.strictEqual(prepare1.input.provider, "codex");
          assert.strictEqual(prepare1.input.lane, "call");
          assert.strictEqual(prepare1.input.ephemeral, true);
          assert.strictEqual(prepare1.input.model, "gpt-5-codex");
          assert.strictEqual(release1.input.reason, "normal");

          // 2. CLI failure -> releases lease with reason: "error".
          execExitCode = 1;
          const failExit = yield* Effect.exit(hookedGen.generateThreadTitle(titleInput));
          assert.isTrue(Exit.isFailure(failExit));
          const releasesAfterFail = mock.readLog().filter((entry) => entry.op === "release");
          assert.strictEqual(releasesAfterFail.length, 2);
          assert.strictEqual(
            (releasesAfterFail[1]!.input as Record<string, unknown>).reason,
            "error",
          );

          // 3. Hook prepare denied -> fails with TextGenerationError and never spawns codex.
          mock.setMode({ noAvailableAccount: true, retryAfterSeconds: 20 });
          const countBeforeDenied = spawned.length;
          const deniedErr = yield* Effect.flip(hookedGen.generateThreadTitle(titleInput));
          assert.strictEqual(deniedErr._tag, "TextGenerationError");
          assert.include(deniedErr.detail, "No available codex account");
          assert.strictEqual(spawned.length, countBeforeDenied);

          // 4. Managed runtime (`resolveRuntime`) bypasses external launch hook even if env is set.
          execExitCode = 0;
          execOutput = JSON.stringify({ title: "Managed Codex title" });
          const logCountBeforeManaged = mock.readLog().length;
          const managedGen = yield* makeCodexTextGeneration(
            settings,
            {
              PATH: hostEnv.PATH,
              [LAUNCH_HOOK_ENV]: mock.hookCommand,
            },
            undefined,
            Effect.succeed({
              config: settings,
              environment: { PATH: hostEnv.PATH, [LAUNCH_HOOK_ENV]: mock.hookCommand },
              revision: "managed-rev",
            }),
          ).pipe(Effect.provide(testLayer));
          const managedTitle = yield* managedGen.generateThreadTitle(titleInput);
          assert.strictEqual(managedTitle.title, "Managed Codex title");
          assert.strictEqual(mock.readLog().length, logCountBeforeManaged);
          assert.strictEqual(spawned.at(-1)!.command, "/usr/local/bin/codex");

          // 5. Unset hook env -> direct CLI spawn without calling hook.
          execOutput = JSON.stringify({ title: "Direct Codex title" });
          const logCountBeforeDirect = mock.readLog().length;
          const directGen = yield* makeCodexTextGeneration(settings, {
            PATH: hostEnv.PATH,
          }).pipe(Effect.provide(testLayer));
          const directTitle = yield* directGen.generateThreadTitle(titleInput);
          assert.strictEqual(directTitle.title, "Direct Codex title");
          assert.strictEqual(mock.readLog().length, logCountBeforeDirect);
          assert.strictEqual(spawned.at(-1)!.command, "/usr/local/bin/codex");
        } finally {
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "makeAntigravityTextGeneration routes through ephemeral call-lane launch hook when configured and falls back directly when unset",
    () =>
      Effect.gen(function* () {
        const dir = createTempDir("t3-lh-agy-textgen-");
        try {
          const mock = writeMockHookScript(dir);
          const profileDirectory = NodePath.join(dir, "profile");
          NodeFS.mkdirSync(NodePath.join(profileDirectory, "config"), { recursive: true });
          // Host profile has a hook, so direct mode would reject it — while the leased container is clean.
          NodeFS.writeFileSync(
            NodePath.join(profileDirectory, "config", "hooks.json"),
            JSON.stringify({ hooks: { PreInvocation: [{ command: "do-not-run" }] } }),
          );

          const observedSessions: Array<LaunchHookPreparedSession | undefined> = [];
          const order: Array<string> = [];
          let shouldFailPrompt = false;
          const makeMockRuntime = (cwd: string) =>
            Effect.gen(function* () {
              const session = yield* LaunchHookSessionContext;
              observedSessions.push(session);
              let updateHandler:
                | ((notification: {
                    readonly sessionId: string;
                    readonly update: {
                      readonly sessionUpdate: "agent_message_chunk";
                      readonly content: { readonly type: "text"; readonly text: string };
                    };
                  }) => Effect.Effect<void>)
                | undefined;
              const sessionId = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  const releaseCount = mock
                    .readLog()
                    .filter((entry) => entry.op === "release").length;
                  order.push(`runtime-closed:releases=${releaseCount}`);
                }),
              );
              const runtime = {
                start: () => Effect.succeed({ sessionId, configOptions: [], modes: null }),
                setMode: () => Effect.void,
                getConfigOptions: Effect.succeed([]),
                getEvents: () => Stream.empty,
                setModel: () => Effect.void,
                setConfigOption: () => Effect.void,
                prompt: () =>
                  Effect.gen(function* () {
                    if (shouldFailPrompt) {
                      return { stopReason: "cancelled" as const };
                    }
                    if (updateHandler) {
                      yield* updateHandler({
                        sessionId,
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          content: {
                            type: "text",
                            text: JSON.stringify({ title: "Hooked Agy title" }),
                          },
                        },
                      });
                    }
                    return { stopReason: "end_turn" as const };
                  }),
                cancel: Effect.void,
                handleSessionUpdate: (handler: typeof updateHandler) =>
                  Effect.sync(() => {
                    updateHandler = handler;
                  }),
                handleRequestPermission: () => Effect.void,
                handleElicitation: () => Effect.void,
                handleReadTextFile: () => Effect.void,
                handleWriteTextFile: () => Effect.void,
                handleCreateTerminal: () => Effect.void,
                handleTerminalOutput: () => Effect.void,
                handleTerminalWaitForExit: () => Effect.void,
                handleTerminalKill: () => Effect.void,
                handleTerminalRelease: () => Effect.void,
                handleUnknownExtRequest: () => Effect.void,
              };
              void cwd;
              return session !== undefined
                ? bindAntigravityRuntimeState(runtime, launchHookAntigravityRuntimeState(session))
                : runtime;
            });

          const hookedGen = yield* makeAntigravityTextGeneration({
            profileDirectory,
            defaultModel: Effect.succeed("gemini-default-slug"),
            environment: { ...process.env, [LAUNCH_HOOK_ENV]: mock.hookCommand },
            withProcess: (_stop, task) => task,
            makeRuntime: makeMockRuntime as never,
          }).pipe(Effect.provide(NodeServices.layer));

          const titleInput = {
            cwd: dir,
            message: "Wire Antigravity text generation through launch hook",
            modelSelection: {
              instanceId: ProviderInstanceId.make("antigravity"),
              model: ANTIGRAVITY_DEFAULT_MODEL,
            },
          };

          // 1. Configured via T3CODE_LAUNCH_HOOK -> prepares agy/call/acp with resolved defaultModel,
          // checks availability on leased hostConfigDir (not host profile), closes runtime before release.
          const title = yield* hookedGen.generateThreadTitle(titleInput);
          assert.strictEqual(title.title, "Hooked Agy title");
          assert.strictEqual(observedSessions.length, 1);
          assert.isDefined(observedSessions[0]);
          assert.strictEqual(observedSessions[0]!.provider, "agy");
          assert.deepStrictEqual(order, ["runtime-closed:releases=0"]);

          const log1 = mock.readLog();
          const prepare1 = log1.find((entry) => entry.op === "prepare") as {
            readonly input: Record<string, unknown>;
          };
          const release1 = log1.find((entry) => entry.op === "release") as {
            readonly input: Record<string, unknown>;
          };
          assert.strictEqual(prepare1.input.provider, "agy");
          assert.strictEqual(prepare1.input.lane, "call");
          assert.strictEqual(prepare1.input.ephemeral, true);
          assert.strictEqual(prepare1.input.command_kind, "acp");
          assert.strictEqual(prepare1.input.model, "gemini-default-slug");
          assert.strictEqual(release1.input.reason, "normal");

          // 2. Cancelled prompt -> releases lease with reason: "error".
          shouldFailPrompt = true;
          const failExit = yield* Effect.exit(hookedGen.generateThreadTitle(titleInput));
          assert.isTrue(Exit.isFailure(failExit));
          const releasesAfterFail = mock.readLog().filter((entry) => entry.op === "release");
          assert.strictEqual(releasesAfterFail.length, 2);
          assert.strictEqual(
            (releasesAfterFail[1]!.input as Record<string, unknown>).reason,
            "error",
          );

          // 3. Hook prepare denied -> fails with TextGenerationError and never calls makeRuntime.
          mock.setMode({ noAvailableAccount: true, retryAfterSeconds: 25 });
          const countBeforeDenied = observedSessions.length;
          const deniedErr = yield* Effect.flip(hookedGen.generateThreadTitle(titleInput));
          assert.strictEqual(deniedErr._tag, "TextGenerationError");
          assert.include(deniedErr.detail, "No available agy account");
          assert.strictEqual(observedSessions.length, countBeforeDenied);

          // 4. Unset hook env -> direct fallback (checks profileDirectory directly, no hook call).
          shouldFailPrompt = false;
          const cleanProfile = NodePath.join(dir, "clean-profile");
          NodeFS.mkdirSync(cleanProfile, { recursive: true });
          const logCountBeforeDirect = mock.readLog().length;
          const hostEnv = yield* HostProcess.Environment;
          const directGen = yield* makeAntigravityTextGeneration({
            profileDirectory: cleanProfile,
            environment: { PATH: hostEnv.PATH },
            withProcess: (_stop, task) => task,
            makeRuntime: makeMockRuntime as never,
          }).pipe(Effect.provide(NodeServices.layer));
          const directTitle = yield* directGen.generateThreadTitle(titleInput);
          assert.strictEqual(directTitle.title, "Hooked Agy title");
          assert.strictEqual(mock.readLog().length, logCountBeforeDirect);
          assert.isUndefined(observedSessions.at(-1));
        } finally {
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }
      }),
  );

  it("clears inherited CLAUDE_CONFIG_DIR when session.env omits it (#919) and aligns host hook env (#916)", () => {
    const claudeSession: LaunchHookPreparedSession = {
      sessionId: "s-clear-claude-dir",
      provider: "claude",
      leaseId: "l-clear",
      leaseEpoch: 1,
      hostConfigDir: "/tmp/lease/.claude",
      mounts: [{ src: "/tmp/lease/.claude", dst: "/home/u/.claude", rw: true }],
      env: { HOOK_ONLY: "1" },
      extraArgs: [],
    };
    const cleared = applyLaunchHookClaudeEnvironment(
      { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: "/ambient/custom-claude" },
      claudeSession,
    );
    assert.strictEqual(cleared.CLAUDE_CONFIG_DIR, undefined);
    assert.strictEqual(cleared.HOOK_ONLY, "1");

    const hostOn = withHostLaunchHookEnvironment(
      { PATH: "/usr/bin", [LAUNCH_HOOK_ENV]: "" },
      { [LAUNCH_HOOK_ENV]: "/usr/local/bin/hook" },
    );
    assert.strictEqual(hostOn[LAUNCH_HOOK_ENV], "/usr/local/bin/hook");

    const hostOff = withHostLaunchHookEnvironment(
      { PATH: "/usr/bin", [LAUNCH_HOOK_ENV]: "/per-instance/hook", [AGENT_LAUNCH_HOOK_ENV]: "/x" },
      {},
    );
    assert.strictEqual(hostOff[LAUNCH_HOOK_ENV], undefined);
    assert.strictEqual(hostOff[AGENT_LAUNCH_HOOK_ENV], undefined);
  });

  it.live(
    "creates a private 0o700 probe dir cleaned up on scope exit and prunes stale host_config_dir records",
    () =>
      Effect.gen(function* () {
        let createdParentDir = "";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const env = yield* makeLaunchHookIsolatedProbeEnvironment("claude", {
              PATH: "/usr/bin",
            });
            const probeDir = env.CLAUDE_CONFIG_DIR!;
            createdParentDir = NodePath.dirname(probeDir);
            assert.isFalse(NodeFS.existsSync(probeDir));
            const mode = NodeFS.statSync(createdParentDir).mode & 0o777;
            assert.strictEqual(mode, 0o700);
          }),
        );
        assert.isFalse(NodeFS.existsSync(createdParentDir));

        const stateDir = createTempDir("t3-launch-hook-prune-");
        try {
          const liveDirs = [1, 2, 3, 4].map((i) => {
            const dir = NodePath.join(stateDir, `cfg-${i}`);
            NodeFS.mkdirSync(dir, { recursive: true });
            return dir;
          });
          // Session 1: active & backdated -> must be protected.
          // Session 2: dangling hostConfigDir (removed on disk) -> pruned immediately.
          // Session 3: backdated & unread -> pruned by maxAgeMs.
          // Session 4: backdated then read -> read refreshes mtime so it survives.
          for (let i = 0; i < 4; i++) {
            yield* persistLaunchHookHostConfigDir({
              stateDir,
              provider: "claude",
              providerSessionId: `psess-prune-${i + 1}`,
              hostConfigDir: liveDirs[i]!,
            });
          }
          NodeFS.rmSync(liveDirs[1]!, { recursive: true, force: true });

          const recordsDir = NodePath.join(stateDir, "launch-hook-sessions");
          const files = NodeFS.readdirSync(recordsDir).filter((name) => name.endsWith(".json"));
          assert.strictEqual(files.length, 4);
          const nowSec = (yield* Clock.currentTimeMillis) / 1000;
          for (const name of files) {
            NodeFS.utimesSync(NodePath.join(recordsDir, name), nowSec - 7200, nowSec - 7200);
          }

          // Reading session 4 refreshes its mtime so TTL pruning retains it.
          assert.strictEqual(
            yield* readLaunchHookHostConfigDir({
              stateDir,
              provider: "claude",
              providerSessionId: "psess-prune-4",
            }),
            liveDirs[3],
          );

          const activeIds = new Set(["psess-prune-1"]);
          const removed = yield* pruneLaunchHookHostConfigDirs({
            stateDir,
            isSessionActive: (id) => activeIds.has(id),
            maxAgeMs: 3_600_000,
            maxEntries: 2,
          });
          assert.strictEqual(removed, 2);
          assert.strictEqual(
            yield* readLaunchHookHostConfigDir({
              stateDir,
              provider: "claude",
              providerSessionId: "psess-prune-1",
            }),
            liveDirs[0],
          );
          assert.strictEqual(
            yield* readLaunchHookHostConfigDir({
              stateDir,
              provider: "claude",
              providerSessionId: "psess-prune-2",
            }),
            undefined,
          );
          assert.strictEqual(
            yield* readLaunchHookHostConfigDir({
              stateDir,
              provider: "claude",
              providerSessionId: "psess-prune-3",
            }),
            undefined,
          );
          assert.strictEqual(
            yield* readLaunchHookHostConfigDir({
              stateDir,
              provider: "claude",
              providerSessionId: "psess-prune-4",
            }),
            liveDirs[3],
          );

          // Transient read errors must keep valid records, and a session activating mid-scan
          // must not be deleted during the removal pass.
          const realFs = yield* FileSystem.FileSystem;
          const failReadFs = FileSystem.FileSystem.of({
            ...realFs,
            readFileString: (filePath) =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: filePath,
                  description: "simulated EACCES",
                }),
              ),
          });
          assert.strictEqual(
            yield* pruneLaunchHookHostConfigDirs({
              stateDir,
              maxAgeMs: 0,
              maxEntries: 0,
            }).pipe(Effect.provideService(FileSystem.FileSystem, failReadFs)),
            0,
          );
          assert.strictEqual(
            yield* readLaunchHookHostConfigDir({
              stateDir,
              provider: "claude",
              providerSessionId: "psess-prune-4",
            }),
            liveDirs[3],
          );

          // Simulate psess-prune-4 becoming active after readFileString but before remove.
          let activatedDuringScan = false;
          const racingFs = FileSystem.FileSystem.of({
            ...realFs,
            readFileString: (filePath, encoding) =>
              realFs.readFileString(filePath, encoding).pipe(
                Effect.tap((content) =>
                  Effect.sync(() => {
                    if (content.includes("psess-prune-4")) {
                      activatedDuringScan = true;
                      activeIds.add("psess-prune-4");
                    }
                  }),
                ),
              ),
          });
          assert.strictEqual(
            yield* pruneLaunchHookHostConfigDirs({
              stateDir,
              isSessionActive: (id) => activeIds.has(id),
              maxAgeMs: 0,
              maxEntries: 0,
            }).pipe(Effect.provideService(FileSystem.FileSystem, racingFs)),
            0,
          );
          assert.isTrue(activatedDuringScan);
          assert.strictEqual(
            yield* readLaunchHookHostConfigDir({
              stateDir,
              provider: "claude",
              providerSessionId: "psess-prune-4",
            }),
            liveDirs[3],
          );
        } finally {
          NodeFS.rmSync(stateDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
