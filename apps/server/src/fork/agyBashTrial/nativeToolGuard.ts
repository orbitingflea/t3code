import {
  ProviderDriverKind,
  type ProviderInstanceId,
  ProviderSetupError,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { AcpAdapterV2RuntimeInput } from "@t3tools/provider-acp/server/adapter";
import type { AcpSpawnInput } from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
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
const sessionRootDir = "agy-bash-trial";
const rootSkipNames: ReadonlySet<string> = new Set(["config", "trial-plugins"]);
const configSkipNames: ReadonlySet<string> = new Set(["plugins.json"]);
let tempSeq = 0;

export const makeNativeToolGuard = Effect.fn("AgyBashTrial.make")(function* (
  id: ProviderInstanceId,
) {
  if (!bashTrialEnabled(yield* HostProcess.Environment, id)) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const digest = yield* Digest.Digest;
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
    const sessionKey = Hex.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(`${id}\0${input.threadId}`)),
    ).slice(0, 32);
    const dir = path.join(host.paths.stateDir, sessionRootDir, sessionKey);
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(Effect.mapError(error));
    const state = { marker: path.join(dir, "active"), hasMcp: false };
    sessions.set(input.threadId, state);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (sessions.get(input.threadId) === state) sessions.delete(input.threadId);
      }),
    );
    const session = yield* openInner(input);
    let active = yield* fs.exists(state.marker).pipe(Effect.orElseSucceed(() => false));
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

export const makeGuardedSpawn = (
  instanceId: ProviderInstanceId,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) => {
  const locks = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  const withRootLock = <A, E, R>(root: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const existing = locks.get(root);
        if (existing) {
          existing.users += 1;
          return existing;
        }
        const entry = { semaphore: Semaphore.makeUnsafe(1), users: 1 };
        locks.set(root, entry);
        return entry;
      }),
      (entry) => entry.semaphore.withPermit(effect),
      (entry) =>
        Effect.sync(() => {
          entry.users -= 1;
          if (entry.users === 0 && locks.get(root) === entry) locks.delete(root);
        }),
    );

  return (spawn: AcpSpawnInput, state: AntigravityRuntimeState, marker: string | undefined) => {
    if (marker === undefined) return Effect.succeed(spawn);
    const root = path.join(path.dirname(marker), "profile");
    return withRootLock(root, withNativeToolGuard(spawn, state, marker, root)).pipe(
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
  };
};

// agy has no per-process hooks flag. Give each session a stable config view, sharing
// the existing account and conversation directories without editing plugins.json.
const withNativeToolGuard = Effect.fn("AgyBashTrial.profile")(function* (
  spawn: AcpSpawnInput,
  state: AntigravityRuntimeState,
  marker: string,
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = path.join(root, "config");
  const plugins = path.join(root, "trial-plugins");
  const dir = path.join(plugins, plugin);
  yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
  yield* fs.makeDirectory(config, { recursive: true });
  yield* fs.makeDirectory(dir, { recursive: true });

  const appTarget = path.join(state.root, state.appFolder);
  if (!(yield* fs.exists(appTarget))) {
    yield* fs.makeDirectory(appTarget, { recursive: true });
  }

  const syncSymlink = Effect.fnUntraced(function* (target: string, link: string) {
    const current = yield* fs.readLink(link).pipe(Effect.option);
    if (Option.isSome(current) && current.value === target) return;
    if (Option.isNone(current)) {
      const info = yield* fs.stat(link).pipe(Effect.option);
      if (Option.isSome(info) && info.value.type === "Directory") {
        yield* fs.remove(link, { recursive: true, force: true });
      }
    }
    const tmp = path.join(path.dirname(link), `.t3-link-${process.pid}-${++tempSeq}`);
    yield* fs.symlink(target, tmp).pipe(
      Effect.andThen(fs.rename(tmp, link)),
      Effect.onError(() => fs.remove(tmp, { force: true }).pipe(Effect.ignore)),
    );
  });

  const syncLinks = Effect.fnUntraced(function* (
    from: string,
    to: string,
    skip: ReadonlySet<string>,
  ) {
    const desired = new Map<string, string>();
    if (yield* fs.exists(from)) {
      for (const name of yield* fs.readDirectory(from)) {
        if (!skip.has(name)) desired.set(name, path.join(from, name));
      }
    }
    for (const [name, target] of desired) {
      yield* syncSymlink(target, path.join(to, name));
    }
    for (const name of yield* fs.readDirectory(to)) {
      if (skip.has(name) || desired.has(name)) continue;
      const entry = path.join(to, name);
      const isLink = yield* fs.readLink(entry).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (isLink) yield* fs.remove(entry, { force: true });
    }
  });

  const syncFile = Effect.fnUntraced(function* (filePath: string, content: string) {
    const current = yield* fs
      .readFileString(filePath)
      .pipe(Effect.orElseSucceed((): string | undefined => undefined));
    if (current === content) return;
    const tmp = path.join(path.dirname(filePath), `.t3-tmp-${process.pid}-${++tempSeq}`);
    yield* fs.writeFileString(tmp, content).pipe(
      Effect.andThen(fs.rename(tmp, filePath)),
      Effect.onError(() => fs.remove(tmp, { force: true }).pipe(Effect.ignore)),
    );
  });

  const source = path.join(state.root, "config");
  yield* syncLinks(state.root, root, rootSkipNames);
  yield* syncLinks(source, config, configSkipNames);

  const original = path.join(source, "plugins.json");
  yield* syncFile(
    path.join(config, "plugins.json"),
    encode({
      ...((yield* fs.exists(original)) ? { inherits: [{ path: original }] } : {}),
      entries: [{ path: plugins, include_only: [plugin] }],
    }),
  );
  yield* syncFile(path.join(dir, "plugin.json"), encode({ name: plugin, version: "1.0.0" }));
  yield* syncFile(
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
  yield* syncFile(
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
