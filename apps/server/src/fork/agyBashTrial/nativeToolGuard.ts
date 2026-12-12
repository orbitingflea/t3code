import {
  ProviderDriverKind,
  type ProviderInstanceId,
  ProviderSetupError,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { AcpAdapterV2RuntimeInput } from "@t3tools/provider-acp/server/adapter";
import type { AcpSpawnInput } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type { AntigravityRuntimeState } from "../antigravityCliRuntime/antigravityCliRuntime.ts";
import { bashTrialEnabled } from "./BashTrial.ts";
const NATIVE_RUN_COMMAND_DENY_REASON =
  "Native `run_command` is disabled in this session. Use the T3 `bash` tool instead (direct, `call_mcp_tool`, or `tool_call`).";

const NATIVE_SCHEDULE_DENY_REASON =
  "Native `schedule` is disabled in this session. Use T3 `schedule_task` instead (discover with `tool_search`, run via `tool_call` or `call_mcp_tool`).";

const NATIVE_TOOL_GUARD_ACTIVE_GUIDANCE =
  "Native `run_command` and `schedule` are disabled in this session. Use the T3 `bash` tool for shell commands (direct, `call_mcp_tool`, or `tool_call`) and T3 `schedule_task` for timers and recurring schedules (via `tool_search` and `tool_call`, or `call_mcp_tool`).";

const NATIVE_TOOL_GUARD_INACTIVE_GUIDANCE =
  "Native `run_command` and `schedule` are no longer blocked by the T3 `bash` trial in this mode.";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const plugin = "t3-agy-bash-trial";

export const makeNativeToolGuard = Effect.fn("AgyBashTrial.make")(function* (
  id: ProviderInstanceId,
) {
  if (!bashTrialEnabled(yield* HostProcess.Environment, id)) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sessions = new Map<string, { marker: string; hasMcp: boolean }>();
  const forRuntime = (input: AcpAdapterV2RuntimeInput) => {
    const state = sessions.get(input.processEnvironment?.T3CODE_THREAD_ID ?? "");
    if (!state) return undefined;
    state.hasMcp = input.mcpServers.some((server) => "name" in server && server.name === "t3-code");
    return state.hasMcp ? state.marker : undefined;
  };

  const open = Effect.fn("AgyBashTrial.open")(function* (
    input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    openInner: ProviderAdapter.ProviderAdapterV2["Service"]["openSession"],
  ) {
    const error = (cause: unknown) =>
      new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: ProviderDriverKind.make("antigravity"),
        providerSessionId: input.providerSessionId,
        cause,
      });
    const dir = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-agy-mode-" })
      .pipe(Effect.mapError(error));
    const state = { marker: path.join(dir, "active"), hasMcp: false };
    sessions.set(input.threadId, state);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (sessions.get(input.threadId) === state) sessions.delete(input.threadId);
      }),
    );
    const session = yield* openInner(input);
    let active = false;
    const prepare = Effect.fn("AgyBashTrial.prepare")(function* <
      T extends
        | ProviderAdapter.ProviderAdapterV2TurnInput
        | ProviderAdapter.ProviderAdapterV2ResumeTurnInput,
    >(turn: T) {
      const policy = turn.runtimePolicy;
      const enabled =
        policy.runtimeMode === "full-access" &&
        policy.interactionMode === "default" &&
        (policy.maxRuntimeMode === undefined || policy.maxRuntimeMode === "full-access");
      const wasActive = active;
      if (enabled !== active) {
        yield* (
          enabled ? fs.writeFileString(state.marker, "1") : fs.remove(state.marker, { force: true })
        ).pipe(Effect.mapError(error));
        active = enabled;
      }
      if (!state.hasMcp || (!enabled && !wasActive)) return turn;
      const text = enabled
        ? NATIVE_TOOL_GUARD_ACTIVE_GUIDANCE
        : NATIVE_TOOL_GUARD_INACTIVE_GUIDANCE;
      return {
        ...turn,
        appContext: [...(turn.appContext ?? []), { key: "t3_agy_bash_trial", text }],
      };
    });
    return {
      ...session,
      startTurn: (turn) => prepare(turn).pipe(Effect.flatMap(session.startTurn)),
      ...(session.resumeTurn
        ? { resumeTurn: (turn) => prepare(turn).pipe(Effect.flatMap(session.resumeTurn!)) }
        : {}),
    } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
  });
  return { open, forRuntime };
});

export const makeGuardedSpawn =
  (instanceId: ProviderInstanceId, fileSystem: FileSystem.FileSystem, path: Path.Path) =>
  (spawn: AcpSpawnInput, state: AntigravityRuntimeState, marker: string | undefined) =>
    marker === undefined
      ? Effect.succeed(spawn)
      : withNativeToolGuard(spawn, state, marker).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.mapError(
            (cause) =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not prepare Antigravity native tool guard plugin.",
                cause,
              }),
          ),
        );

// agy has no per-process hooks flag. Give it a private config view, sharing
// the existing account and conversation directories without editing plugins.json.
const withNativeToolGuard = Effect.fn("AgyBashTrial.profile")(function* (
  spawn: AcpSpawnInput,
  state: AntigravityRuntimeState,
  marker: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-profile-" });
  const config = path.join(root, "config");
  const plugins = path.join(root, "trial-plugins");
  const dir = path.join(plugins, plugin);
  yield* fs.makeDirectory(config);
  yield* fs.makeDirectory(dir, { recursive: true });
  const source = path.join(state.root, "config");
  for (const [from, to, skip] of [
    [state.root, root, "config"],
    [source, config, "plugins.json"],
  ] as const) {
    if (!(yield* fs.exists(from))) continue;
    for (const name of yield* fs.readDirectory(from)) {
      if (name !== skip) yield* fs.symlink(path.join(from, name), path.join(to, name));
    }
  }
  if (!(yield* fs.exists(path.join(state.root, state.appFolder)))) {
    yield* fs.makeDirectory(path.join(state.root, state.appFolder), { recursive: true });
    yield* fs.symlink(path.join(state.root, state.appFolder), path.join(root, state.appFolder));
  }
  const original = path.join(source, "plugins.json");
  yield* fs.writeFileString(
    path.join(config, "plugins.json"),
    encode({
      ...((yield* fs.exists(original)) ? { inherits: [{ path: original }] } : {}),
      entries: [{ path: plugins, include_only: [plugin] }],
    }),
  );
  yield* fs.writeFileString(
    path.join(dir, "plugin.json"),
    encode({ name: plugin, version: "1.0.0" }),
  );
  yield* fs.writeFileString(
    path.join(dir, "hooks.json"),
    encode({
      [plugin]: {
        PreToolUse: [
          {
            matcher: "^(run_command|schedule)$",
            hooks: [
              {
                type: "command",
                command: 'ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" ./deny.mjs',
                timeout: 5,
              },
            ],
          },
        ],
      },
    }),
  );
  const reasons = encode({
    run_command: NATIVE_RUN_COMMAND_DENY_REASON,
    schedule: NATIVE_SCHEDULE_DENY_REASON,
  });
  yield* fs.writeFileString(
    path.join(dir, "deny.mjs"),
    [
      'import fs from "node:fs";',
      'const name = JSON.parse(fs.readFileSync(0,"utf8")).toolCall?.name;',
      `const reason = ${reasons}[name];`,
      `console.log(JSON.stringify(reason && fs.existsSync(${encode(marker)}) ? {decision:"deny", reason} : {}));`,
    ].join("\n"),
  );
  const args = [...spawn.args];
  const index = args.lastIndexOf("--gemini-dir");
  if (index === -1) args.push("--gemini-dir", root);
  else args[index + 1] = root;
  return { ...spawn, args };
});
