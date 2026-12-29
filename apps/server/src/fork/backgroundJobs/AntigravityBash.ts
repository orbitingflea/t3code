import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { AcpAdapterRuntimeInput } from "@t3tools/provider-acp/server/adapter";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import {
  BASH_PROVIDERS,
  bashMcpListedEpoch,
  T3BashUnavailableError,
  usesBash,
} from "./BashAccess.ts";

const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");

interface RuntimeBashState {
  readonly threadId: ThreadId | undefined;
  readonly marker: string | undefined;
  active: boolean;
  connectedProviderSessionId: string | undefined;
}

// A host-installed PreToolUse hook checks the file on each call. Each ACP process gets its own
// marker path (absent on disk until T3 MCP connects), while keeping that env var across mode changes.
export const makeAntigravityBash = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost;
  const random = yield* SecureRandom.SecureRandom;
  const sessions = yield* McpProviderSessions;
  const enabledThreads = new Map<string, number>();
  const runtimeStates = new WeakMap<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    RuntimeBashState
  >();

  // agy connects to session MCP servers synchronously during session activation and reuses
  // that client within the same process, so each runtime proves its own connection once.
  const prepareRuntime = Effect.fn("AntigravityBash.prepareRuntime")(function* (
    input: AcpAdapterRuntimeInput,
    scope: Scope.Scope,
  ) {
    const rawThreadId = input.processEnvironment?.T3CODE_THREAD_ID;
    const threadId = rawThreadId ? (rawThreadId as ThreadId) : undefined;
    const eligible =
      threadId !== undefined &&
      enabledThreads.has(threadId) &&
      input.mcpServers.some((server) => server.name === "t3-code");
    const marker = eligible
      ? path.join(host.paths.stateDir, `bash-${yield* random.uuidV4()}`)
      : undefined;
    if (marker !== undefined) {
      yield* Scope.addFinalizer(scope, fs.remove(marker, { force: true }).pipe(Effect.ignore));
    }
    const environment =
      marker === undefined
        ? {}
        : { processEnvironment: { ...input.processEnvironment, T3CODE_BASH_MARKER: marker } };
    const track = (
      runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    ): AcpSessionRuntime.AcpSessionRuntime["Service"] => {
      const state: RuntimeBashState = {
        threadId,
        marker,
        active: false,
        connectedProviderSessionId: undefined,
      };
      const observe = Effect.fn("AntigravityBash.observe")(function* <A, E, R>(
        effect: Effect.Effect<A, E, R>,
      ) {
        const mcp = threadId === undefined ? undefined : yield* sessions.read(threadId);
        const providerSessionId = mcp?.providerSessionId;
        const before =
          providerSessionId === undefined ? 0 : bashMcpListedEpoch(sessions, providerSessionId);
        const result = yield* effect;
        if (providerSessionId === undefined) {
          state.connectedProviderSessionId = undefined;
        } else if (bashMcpListedEpoch(sessions, providerSessionId) > before) {
          state.connectedProviderSessionId = providerSessionId;
        } else if (state.connectedProviderSessionId !== providerSessionId) {
          state.connectedProviderSessionId = undefined;
        }
        return result;
      });
      const tracked: AcpSessionRuntime.AcpSessionRuntime["Service"] = {
        ...runtime,
        start: () => observe(runtime.start()),
        newSession: (activation) => observe(runtime.newSession(activation)),
        loadSession: (sessionId, activation) => observe(runtime.loadSession(sessionId, activation)),
        resumeSession: (sessionId, activation) =>
          observe(runtime.resumeSession(sessionId, activation)),
        forkSession: (sessionId, activation, meta) =>
          observe(runtime.forkSession(sessionId, activation, meta)),
      };
      runtimeStates.set(tracked, state);
      return tracked;
    };
    return { environment, track };
  });

  const onTurnRuntimeReady = Effect.fn("AntigravityBash.onTurnRuntimeReady")(function* (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy | undefined,
  ) {
    const state = runtimeStates.get(runtime);
    if (state?.threadId === undefined || !enabledThreads.has(state.threadId)) return;
    const mcp = yield* sessions.read(state.threadId);
    const enabled = usesBash(mcp, runtimePolicy);
    if (!enabled) {
      if (state.active && state.marker !== undefined) {
        yield* fs.remove(state.marker, { force: true }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: ANTIGRAVITY_PROVIDER,
                detail: "Could not clear the Antigravity Bash marker.",
                cause,
              }),
          ),
        );
        state.active = false;
      }
      return;
    }
    const connected =
      state.marker !== undefined &&
      mcp !== undefined &&
      state.connectedProviderSessionId === mcp.providerSessionId;
    if (!connected) {
      if (state.active && state.marker !== undefined) {
        const removed = yield* fs.remove(state.marker, { force: true }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (removed) state.active = false;
      }
      yield* Effect.logWarning("Antigravity did not connect to T3 Bash MCP server", {
        threadId: state.threadId,
      });
      const cause = new T3BashUnavailableError();
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: ANTIGRAVITY_PROVIDER,
        detail: cause.message,
        cause,
      });
    }
    if (!state.active) {
      yield* fs.writeFileString(state.marker, "1", { mode: 0o600 }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: ANTIGRAVITY_PROVIDER,
              detail: "Could not write the Antigravity Bash marker.",
              cause,
            }),
        ),
      );
      state.active = true;
    }
  });

  const open = Effect.fn("AntigravityBash.open")(function* (
    input: ProviderAdapter.ProviderAdapterOpenSessionInput,
    openInner: ProviderAdapter.ProviderAdapter["Service"]["openSession"],
  ) {
    const mcp = yield* sessions.read(input.threadId);
    if (!mcp?.capabilities?.has("bash")) return yield* openInner(input);

    enabledThreads.set(input.threadId, (enabledThreads.get(input.threadId) ?? 0) + 1);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        const remaining = (enabledThreads.get(input.threadId) ?? 0) - 1;
        if (remaining > 0) enabledThreads.set(input.threadId, remaining);
        else enabledThreads.delete(input.threadId);
      }),
    );

    const session = yield* openInner(input);
    const prepare = Effect.fn("AntigravityBash.prepare")(function* <
      T extends
        | ProviderAdapter.ProviderAdapterTurnInput
        | ProviderAdapter.ProviderAdapterResumeTurnInput,
    >(turn: T) {
      if (!usesBash(yield* sessions.read(turn.threadId), turn.runtimePolicy)) return turn;
      return {
        ...turn,
        appContext: [
          ...(turn.appContext ?? []),
          { key: "t3_bash", text: BASH_PROVIDERS.antigravity.guidance },
        ],
      };
    });
    return {
      ...session,
      startTurn: (turn) => prepare(turn).pipe(Effect.flatMap(session.startTurn)),
      ...(session.resumeTurn
        ? { resumeTurn: (turn) => prepare(turn).pipe(Effect.flatMap(session.resumeTurn!)) }
        : {}),
    } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
  });
  return { open, prepareRuntime, onTurnRuntimeReady };
});
