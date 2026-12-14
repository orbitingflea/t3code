import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import {
  AcpProviderCapabilitiesV2,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import type { AcpSpawnInput } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapterV2.testkit.ts";
import type { AntigravityRuntimeState } from "../antigravityCliRuntime/antigravityCliRuntime.ts";
import { makeGuardedSpawn, makeNativeToolGuard } from "./nativeToolGuard.ts";

const INSTANCE_PRIMARY = ProviderInstanceId.make("antigravity");
const INSTANCE_SECONDARY = ProviderInstanceId.make("antigravity-2");
const DRIVER = ProviderDriverKind.make("antigravity");
const NOW = DateTime.makeUnsafe("2026-12-14T02:00:00.000Z");

const baseDeps = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const makeTestLayer = (instances = `${INSTANCE_PRIMARY},${INSTANCE_SECONDARY}`) =>
  Layer.mergeAll(
    baseDeps,
    TestProviderHost.layer().pipe(Layer.provide(baseDeps)),
    Layer.succeed(HostProcess.Environment, {
      ...process.env,
      T3CODE_AGY_BASH_INSTANCES: instances,
    }),
  );

const geminiDirFromSpawn = (spawn: AcpSpawnInput): string | undefined => {
  const index = spawn.args.lastIndexOf("--gemini-dir");
  return index === -1 ? undefined : spawn.args[index + 1];
};

const makeOpenInput = (
  instanceId: ProviderInstanceId,
  threadId: ThreadId,
  cwd: string,
): ProviderAdapter.ProviderAdapterV2OpenSessionInput => ({
  threadId,
  providerSessionId: ProviderSessionId.make(`provider-session:${instanceId}:${threadId}`),
  modelSelection: { instanceId, model: "gemini-4-neon" },
  runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd },
});

const makeRuntimeInput = (threadId: ThreadId, cwd: string): AcpAdapterV2RuntimeInput => ({
  cwd,
  runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd },
  mcpServers: [{ name: "t3-code", command: "node", args: [], env: [] }],
  processEnvironment: { T3CODE_THREAD_ID: threadId },
  clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false },
  clientInfo: { name: "t3-code", version: "0.0.0" },
  protocolLogging: {},
  onTermination: () => Effect.void,
});

const makeProviderThread = (
  instanceId: ProviderInstanceId,
  threadId: ThreadId,
  providerSessionId: ProviderSessionId,
): OrchestrationV2ProviderThread => ({
  id: ProviderThreadId.make(`provider-thread:${threadId}`),
  driver: DRIVER,
  providerInstanceId: instanceId,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  status: "active",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: NOW,
  updatedAt: NOW,
});

const makeStubSession = (
  input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
  capturedTurns: Array<ProviderAdapter.ProviderAdapterV2TurnInput>,
): ProviderAdapter.ProviderAdapterV2SessionRuntime => {
  const providerSession: OrchestrationV2ProviderSession = {
    id: input.providerSessionId,
    driver: DRIVER,
    providerInstanceId: input.modelSelection.instanceId,
    status: "ready",
    cwd: input.runtimePolicy.cwd ?? "/tmp",
    model: input.modelSelection.model,
    capabilities: AcpProviderCapabilitiesV2,
    createdAt: NOW,
    updatedAt: NOW,
    lastError: null,
  };
  const providerThread = makeProviderThread(
    input.modelSelection.instanceId,
    input.threadId,
    input.providerSessionId,
  );
  const unsupported = () =>
    Effect.fail(
      new ProviderAdapter.ProviderAdapterProtocolError({
        driver: DRIVER,
        detail: "Not implemented in nativeToolGuard test.",
      }),
    );
  return {
    instanceId: input.modelSelection.instanceId,
    driver: DRIVER,
    providerSessionId: input.providerSessionId,
    providerSession,
    events: Stream.empty,
    ensureThread: () => Effect.succeed(providerThread),
    resumeThread: () => Effect.succeed(providerThread),
    startTurn: (turn) =>
      Effect.sync(() => {
        capturedTurns.push(turn);
      }),
    steerTurn: unsupported,
    interruptTurn: unsupported,
    respondToRuntimeRequest: unsupported,
    readThreadSnapshot: unsupported,
    rollbackThread: unsupported,
    forkThread: unsupported,
  };
};

const runDenyHook = Effect.fn("nativeToolGuardTest.runDenyHook")(function* (
  denyScriptPath: string,
  toolName: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const payload = `${JSON.stringify({ toolCall: { name: toolName } })}\n`;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(process.execPath, [denyScriptPath], {
          stdin: Stream.make(new TextEncoder().encode(payload)),
        }),
      );
      const stdout = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
      const exitCode = yield* child.exitCode;
      expect(Number(exitCode)).toBe(0);
      return JSON.parse(stdout.trim()) as {
        readonly decision?: string;
        readonly reason?: string;
      };
    }),
  );
});

const createStateRoot = Effect.fn("nativeToolGuardTest.createStateRoot")(function* (
  root: string,
  options: {
    readonly appFolder?: "antigravity-cli" | "antigravity-acp";
    readonly configFiles?: Readonly<Record<string, string>>;
    readonly extraDirs?: ReadonlyArray<string>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const appFolder = options.appFolder ?? "antigravity-cli";
  yield* fs.makeDirectory(path.join(root, appFolder), { recursive: true });
  yield* fs.makeDirectory(path.join(root, "config"), { recursive: true });
  yield* fs.writeFileString(path.join(root, "AGENTS.md"), `# agents from ${root}\n`);
  for (const [name, content] of Object.entries(
    options.configFiles ?? {
      "mcp_config.json": `{"source":${JSON.stringify(root)}}`,
      "plugins.json": `{"entries":[{"path":${JSON.stringify(root)}}]}`,
    },
  )) {
    yield* fs.writeFileString(path.join(root, "config", name), content);
  }
  for (const rel of options.extraDirs ?? []) {
    yield* fs.makeDirectory(path.join(root, rel), { recursive: true });
  }
  return { runtime: "cli", root, appFolder } satisfies AntigravityRuntimeState;
});

it.effect("reuses one stable profile directory across runtime respawns inside a session", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-guard-respawn-" });
    const state = yield* createStateRoot(path.join(tmp, "source-home"));
    const guard = yield* makeNativeToolGuard(INSTANCE_PRIMARY);
    expect(guard).toBeDefined();
    const guardSpawn = makeGuardedSpawn(INSTANCE_PRIMARY, fs, path);
    const threadId = ThreadId.make("thread:respawn-stable");
    const openInput = makeOpenInput(INSTANCE_PRIMARY, threadId, tmp);
    yield* guard!.open(openInput, (input) => Effect.succeed(makeStubSession(input, [])));

    const baseSpawn: AcpSpawnInput = {
      command: "agy",
      args: ["acp", "--gemini-dir", state.root, "--app-data-dir", state.appFolder],
      cwd: tmp,
    };

    const scope1 = yield* Scope.make();
    const marker1 = guard!.forRuntime(makeRuntimeInput(threadId, tmp));
    expect(marker1).toBeDefined();
    const spawn1 = yield* guardSpawn(baseSpawn, state, marker1).pipe(
      Effect.provideService(Scope.Scope, scope1),
    );
    const dir1 = geminiDirFromSpawn(spawn1);
    expect(dir1).toBeDefined();
    yield* Scope.close(scope1, Exit.void);

    expect(yield* fs.exists(dir1!)).toBe(true);

    const scope2 = yield* Scope.make();
    const marker2 = guard!.forRuntime(makeRuntimeInput(threadId, tmp));
    const spawn2 = yield* guardSpawn(baseSpawn, state, marker2).pipe(
      Effect.provideService(Scope.Scope, scope2),
    );
    const dir2 = geminiDirFromSpawn(spawn2);
    yield* Scope.close(scope2, Exit.void);

    expect(dir2).toBe(dir1);
    expect(yield* fs.readLink(path.join(dir2!, state.appFolder))).toBe(
      path.join(state.root, state.appFolder),
    );
    expect(
      yield* fs.exists(path.join(dir2!, "trial-plugins", "t3-agy-bash-trial", "deny.mjs")),
    ).toBe(true);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "reuses the same profile directory across session close/reopen and server restarts outside providers/antigravity",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-guard-restart-" });
      const state = yield* createStateRoot(path.join(tmp, "source-home"));
      const threadId = ThreadId.make("thread:restart-stable");
      const openInput = makeOpenInput(INSTANCE_PRIMARY, threadId, tmp);
      const baseSpawn: AcpSpawnInput = {
        command: "agy",
        args: ["acp", "--gemini-dir", state.root, "--app-data-dir", state.appFolder],
        cwd: tmp,
      };

      const spawnInFreshGuard = Effect.gen(function* () {
        const guard = yield* makeNativeToolGuard(INSTANCE_PRIMARY);
        expect(guard).toBeDefined();
        const guardSpawn = makeGuardedSpawn(INSTANCE_PRIMARY, fs, path);
        const sessionScope = yield* Scope.make();
        yield* guard!
          .open(openInput, (input) => Effect.succeed(makeStubSession(input, [])))
          .pipe(Effect.provideService(Scope.Scope, sessionScope));
        const marker = guard!.forRuntime(makeRuntimeInput(threadId, tmp));
        const runtimeScope = yield* Scope.make();
        const spawn = yield* guardSpawn(baseSpawn, state, marker).pipe(
          Effect.provideService(Scope.Scope, runtimeScope),
        );
        yield* Scope.close(runtimeScope, Exit.void);
        yield* Scope.close(sessionScope, Exit.void);
        return { marker, geminiDir: geminiDirFromSpawn(spawn) };
      });

      const first = yield* spawnInFreshGuard;
      const second = yield* spawnInFreshGuard;

      expect(first.geminiDir).toBeDefined();
      expect(second.geminiDir).toBe(first.geminiDir);
      expect(second.marker).toBe(first.marker);
      expect(first.geminiDir!.startsWith(path.join(host.paths.stateDir, "agy-bash-trial"))).toBe(
        true,
      );
      expect(first.geminiDir!.includes(path.join("providers", "antigravity"))).toBe(false);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect("isolates profile directories per thread and per provider instance", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-guard-isolation-" });
    const state = yield* createStateRoot(path.join(tmp, "source-home"));
    const guardPrimary = yield* makeNativeToolGuard(INSTANCE_PRIMARY);
    const guardSecondary = yield* makeNativeToolGuard(INSTANCE_SECONDARY);
    const spawnPrimary = makeGuardedSpawn(INSTANCE_PRIMARY, fs, path);
    const spawnSecondary = makeGuardedSpawn(INSTANCE_SECONDARY, fs, path);
    const baseSpawn: AcpSpawnInput = {
      command: "agy",
      args: ["acp", "--gemini-dir", state.root],
      cwd: tmp,
    };

    const threadA = ThreadId.make("thread:iso-a");
    const threadB = ThreadId.make("thread:iso-b");

    yield* guardPrimary!.open(makeOpenInput(INSTANCE_PRIMARY, threadA, tmp), (input) =>
      Effect.succeed(makeStubSession(input, [])),
    );
    yield* guardPrimary!.open(makeOpenInput(INSTANCE_PRIMARY, threadB, tmp), (input) =>
      Effect.succeed(makeStubSession(input, [])),
    );
    yield* guardSecondary!.open(makeOpenInput(INSTANCE_SECONDARY, threadA, tmp), (input) =>
      Effect.succeed(makeStubSession(input, [])),
    );

    const dirPrimaryA = geminiDirFromSpawn(
      yield* spawnPrimary(
        baseSpawn,
        state,
        guardPrimary!.forRuntime(makeRuntimeInput(threadA, tmp)),
      ),
    );
    const dirPrimaryB = geminiDirFromSpawn(
      yield* spawnPrimary(
        baseSpawn,
        state,
        guardPrimary!.forRuntime(makeRuntimeInput(threadB, tmp)),
      ),
    );
    const dirSecondaryA = geminiDirFromSpawn(
      yield* spawnSecondary(
        baseSpawn,
        state,
        guardSecondary!.forRuntime(makeRuntimeInput(threadA, tmp)),
      ),
    );

    expect(new Set([dirPrimaryA, dirPrimaryB, dirSecondaryA]).size).toBe(3);
  }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "clears a persisted active marker and emits inactive guidance when reopening in plan mode after restart",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-guard-mode-" });
      const state = yield* createStateRoot(path.join(tmp, "source-home"));
      const threadId = ThreadId.make("thread:mode-restart");
      const openInput = makeOpenInput(INSTANCE_PRIMARY, threadId, tmp);
      const baseSpawn: AcpSpawnInput = {
        command: "agy",
        args: ["acp", "--gemini-dir", state.root],
        cwd: tmp,
      };

      const providerThread = makeProviderThread(
        INSTANCE_PRIMARY,
        threadId,
        openInput.providerSessionId,
      );

      // Session 1: Turn 1 runs in full-access + default -> marker active, deny.mjs blocks run_command/schedule.
      const turns1: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const guard1 = yield* makeNativeToolGuard(INSTANCE_PRIMARY);
      const guardSpawn1 = makeGuardedSpawn(INSTANCE_PRIMARY, fs, path);
      const scope1 = yield* Scope.make();
      const session1 = yield* guard1!
        .open(openInput, (input) => Effect.succeed(makeStubSession(input, turns1)))
        .pipe(Effect.provideService(Scope.Scope, scope1));
      const marker1 = guard1!.forRuntime(makeRuntimeInput(threadId, tmp));
      const spawn1 = yield* guardSpawn1(baseSpawn, state, marker1).pipe(
        Effect.provideService(Scope.Scope, scope1),
      );
      const profileDir = geminiDirFromSpawn(spawn1)!;
      const denyScript = path.join(profileDir, "trial-plugins", "t3-agy-bash-trial", "deny.mjs");

      yield* session1.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId: INSTANCE_PRIMARY,
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: tmp },
          now: NOW,
          ordinal: 1,
        }),
      );
      expect(turns1[0]?.appContext?.some((entry) => entry.key === "t3_agy_bash_trial")).toBe(true);
      expect((yield* runDenyHook(denyScript, "run_command")).decision).toBe("deny");
      expect((yield* runDenyHook(denyScript, "schedule")).decision).toBe("deny");
      expect(yield* runDenyHook(denyScript, "read_file")).toEqual({});
      yield* Scope.close(scope1, Exit.void);

      // Session 2 (simulated server restart): Turn 2 runs in plan mode -> stale marker removed, tools allowed.
      const turns2: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const guard2 = yield* makeNativeToolGuard(INSTANCE_PRIMARY);
      const guardSpawn2 = makeGuardedSpawn(INSTANCE_PRIMARY, fs, path);
      const scope2 = yield* Scope.make();
      const session2 = yield* guard2!
        .open(openInput, (input) => Effect.succeed(makeStubSession(input, turns2)))
        .pipe(Effect.provideService(Scope.Scope, scope2));
      const marker2 = guard2!.forRuntime(makeRuntimeInput(threadId, tmp));
      const spawn2 = yield* guardSpawn2(baseSpawn, state, marker2).pipe(
        Effect.provideService(Scope.Scope, scope2),
      );
      expect(geminiDirFromSpawn(spawn2)).toBe(profileDir);

      yield* session2.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId: INSTANCE_PRIMARY,
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "plan", cwd: tmp },
          now: NOW,
          ordinal: 2,
        }),
      );
      expect(yield* runDenyHook(denyScript, "run_command")).toEqual({});
      expect(
        turns2[0]?.appContext?.find((entry) => entry.key === "t3_agy_bash_trial")?.text,
      ).toContain("no longer blocked");

      // Turn 3 stays in plan mode -> no repeated guidance.
      yield* session2.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId: INSTANCE_PRIMARY,
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "plan", cwd: tmp },
          now: NOW,
          ordinal: 3,
        }),
      );
      expect(turns2[1]?.appContext).toBeUndefined();

      // Turn 4 returns to full-access + default -> deny reactivates.
      yield* session2.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId: INSTANCE_PRIMARY,
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: tmp },
          now: NOW,
          ordinal: 4,
        }),
      );
      expect((yield* runDenyHook(denyScript, "run_command")).decision).toBe("deny");
      yield* Scope.close(scope2, Exit.void);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "reconciles symlinks and plugins.json idempotently when state.root changes and preserves agy local config files",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-guard-reconcile-" });
      const stateA = yield* createStateRoot(path.join(tmp, "account-a"), {
        configFiles: {
          "mcp_config.json": '{"account":"a"}',
          "old-only.json": '{"stale":true}',
          "plugins.json": '{"entries":[{"path":"/account-a"}]}',
        },
      });
      const stateB = yield* createStateRoot(path.join(tmp, "account-b"), {
        configFiles: {
          "mcp_config.json": '{"account":"b"}',
        },
        extraDirs: ["config/projects"],
      });

      const guard = yield* makeNativeToolGuard(INSTANCE_PRIMARY);
      const guardSpawn = makeGuardedSpawn(INSTANCE_PRIMARY, fs, path);
      const threadId = ThreadId.make("thread:reconcile-root");
      yield* guard!.open(makeOpenInput(INSTANCE_PRIMARY, threadId, tmp), (input) =>
        Effect.succeed(makeStubSession(input, [])),
      );
      const marker = guard!.forRuntime(makeRuntimeInput(threadId, tmp));

      const spawnA = yield* guardSpawn(
        { command: "agy", args: ["acp", "--gemini-dir", stateA.root], cwd: tmp },
        stateA,
        marker,
      );
      const profileDir = geminiDirFromSpawn(spawnA)!;

      // Simulate agy writing local non-symlink files inside its profile config directory.
      yield* fs.writeFileString(path.join(profileDir, "config", ".migrated"), "");
      yield* fs.makeDirectory(path.join(profileDir, "config", "projects"), { recursive: true });
      yield* fs.writeFileString(path.join(profileDir, "config", "projects", "local.txt"), "old");

      const pluginsA = JSON.parse(
        yield* fs.readFileString(path.join(profileDir, "config", "plugins.json")),
      ) as { readonly inherits?: ReadonlyArray<{ readonly path: string }> };
      expect(pluginsA.inherits?.[0]?.path).toBe(path.join(stateA.root, "config", "plugins.json"));

      const spawnB = yield* guardSpawn(
        { command: "agy", args: ["acp", "--gemini-dir", stateB.root], cwd: tmp },
        stateB,
        marker,
      );
      expect(geminiDirFromSpawn(spawnB)).toBe(profileDir);
      expect(yield* fs.readLink(path.join(profileDir, "AGENTS.md"))).toBe(
        path.join(stateB.root, "AGENTS.md"),
      );
      expect(yield* fs.readLink(path.join(profileDir, stateB.appFolder))).toBe(
        path.join(stateB.root, stateB.appFolder),
      );
      expect(yield* fs.readLink(path.join(profileDir, "config", "mcp_config.json"))).toBe(
        path.join(stateB.root, "config", "mcp_config.json"),
      );
      expect(yield* fs.readLink(path.join(profileDir, "config", "projects"))).toBe(
        path.join(stateB.root, "config", "projects"),
      );
      expect(yield* fs.exists(path.join(profileDir, "config", "old-only.json"))).toBe(false);
      expect(yield* fs.exists(path.join(profileDir, "config", ".migrated"))).toBe(true);

      const pluginsB = JSON.parse(
        yield* fs.readFileString(path.join(profileDir, "config", "plugins.json")),
      ) as { readonly inherits?: unknown };
      expect(pluginsB.inherits).toBeUndefined();
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "handles concurrent overlapping spawns on the same session without deleting the shared profile when the older scope closes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-native-guard-overlap-" });
      const state = yield* createStateRoot(path.join(tmp, "source-home"));
      const guard = yield* makeNativeToolGuard(INSTANCE_PRIMARY);
      const guardSpawn = makeGuardedSpawn(INSTANCE_PRIMARY, fs, path);
      const threadId = ThreadId.make("thread:overlap");
      yield* guard!.open(makeOpenInput(INSTANCE_PRIMARY, threadId, tmp), (input) =>
        Effect.succeed(makeStubSession(input, [])),
      );
      const marker = guard!.forRuntime(makeRuntimeInput(threadId, tmp));
      const baseSpawn: AcpSpawnInput = {
        command: "agy",
        args: ["acp", "--gemini-dir", state.root],
        cwd: tmp,
      };

      const oldScope = yield* Scope.make();
      const newScope = yield* Scope.make();
      const [spawn1, spawn2] = yield* Effect.all(
        [
          guardSpawn(baseSpawn, state, marker).pipe(Effect.provideService(Scope.Scope, oldScope)),
          guardSpawn(baseSpawn, state, marker).pipe(Effect.provideService(Scope.Scope, newScope)),
        ],
        { concurrency: "unbounded" },
      );

      const dir1 = geminiDirFromSpawn(spawn1);
      const dir2 = geminiDirFromSpawn(spawn2);
      expect(dir1).toBeDefined();
      expect(dir2).toBe(dir1);

      yield* Scope.close(oldScope, Exit.void);
      expect(yield* fs.exists(path.join(dir2!, "config", "plugins.json"))).toBe(true);
      expect(
        yield* fs.exists(path.join(dir2!, "trial-plugins", "t3-agy-bash-trial", "deny.mjs")),
      ).toBe(true);
      yield* Scope.close(newScope, Exit.void);
    }).pipe(Effect.provide(makeTestLayer())),
);
