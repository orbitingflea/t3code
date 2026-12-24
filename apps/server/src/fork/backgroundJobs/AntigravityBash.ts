import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import type { AcpAdapterRuntimeInput } from "@t3tools/provider-acp/server/adapter";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { BASH_PROVIDERS, usesBash } from "./BashAccess.ts";

// A host-installed PreToolUse hook checks the file on each call. The ACP process
// keeps its environment across turns, including changes to plan and approval modes.
export const makeAntigravityBash = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost;
  const random = yield* SecureRandom.SecureRandom;
  const sessions = yield* McpProviderSessions;
  const markers = new Map<string, string>();

  const environment = (input: AcpAdapterRuntimeInput) => {
    const marker = markers.get(input.processEnvironment?.T3CODE_THREAD_ID ?? "");
    return marker && input.mcpServers.some((server) => server.name === "t3-code")
      ? { processEnvironment: { ...input.processEnvironment, T3CODE_BASH_MARKER: marker } }
      : {};
  };

  const open = Effect.fn("AntigravityBash.open")(function* (
    input: ProviderAdapter.ProviderAdapterOpenSessionInput,
    openInner: ProviderAdapter.ProviderAdapter["Service"]["openSession"],
  ) {
    const mcp = yield* sessions.read(input.threadId);
    if (!mcp?.capabilities?.has("bash")) return yield* openInner(input);

    const marker = path.join(host.paths.stateDir, `bash-${yield* random.uuidV4()}`);
    markers.set(input.threadId, marker);
    const clear = fs.remove(marker, { force: true });
    yield* Effect.addFinalizer(() => {
      if (markers.get(input.threadId) === marker) markers.delete(input.threadId);
      return clear.pipe(Effect.ignore);
    });

    const session = yield* openInner(input);
    let active = false;
    const prepare = Effect.fn("AntigravityBash.prepare")(function* <
      T extends
        | ProviderAdapter.ProviderAdapterTurnInput
        | ProviderAdapter.ProviderAdapterResumeTurnInput,
    >(turn: T) {
      const enabled = usesBash(yield* sessions.read(turn.threadId), turn.runtimePolicy);
      if (active !== enabled) {
        yield* (enabled ? fs.writeFileString(marker, "1", { mode: 0o600 }) : clear).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: ProviderDriverKind.make("antigravity"),
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );
        active = enabled;
      }
      if (!enabled) return turn;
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
  return { open, environment };
});
