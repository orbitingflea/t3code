import type { ProviderSetupError } from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { AcpError } from "effect-acp/errors";

import type { AntigravityRuntimeState } from "../antigravityCliRuntime/antigravityCliRuntime.ts";

export type AntigravityAudioAcpRuntime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  | "start"
  | "setMode"
  | "getConfigOptions"
  | "getEvents"
  | "setModel"
  | "setConfigOption"
  | "prompt"
  | "cancel"
  | "handleSessionUpdate"
  | "handleRequestPermission"
  | "handleElicitation"
  | "handleReadTextFile"
  | "handleWriteTextFile"
  | "handleCreateTerminal"
  | "handleTerminalOutput"
  | "handleTerminalWaitForExit"
  | "handleTerminalKill"
  | "handleTerminalRelease"
  | "handleUnknownExtRequest"
>;

export interface AntigravityAudioRunnerRegistration {
  readonly profileDirectory: string;
  readonly runtimeState?: Effect.Effect<AntigravityRuntimeState>;
  readonly defaultModel?: Effect.Effect<string | undefined>;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly makeRuntime: (
    cwd: string,
  ) => Effect.Effect<AntigravityAudioAcpRuntime, AcpError | ProviderSetupError, Scope.Scope>;
  readonly withProcess: <A, E, R>(
    stop: Effect.Effect<void>,
    task: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderSetupError, R | Scope.Scope>;
}

const registrations = new Set<AntigravityAudioRunnerRegistration>();

export function registerAntigravityAudioRunner(
  registration: AntigravityAudioRunnerRegistration,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.sync(() => {
      registrations.add(registration);
    }),
    () =>
      Effect.sync(() => {
        registrations.delete(registration);
      }),
  );
}

export function getRegisteredAntigravityAudioRunner():
  | AntigravityAudioRunnerRegistration
  | undefined {
  return registrations.values().next().value;
}
