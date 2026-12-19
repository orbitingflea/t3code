import type { ProviderSetupError } from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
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

export interface AntigravityAudioRunnerRegistryShape {
  readonly register: (
    registration: AntigravityAudioRunnerRegistration,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly get: Effect.Effect<AntigravityAudioRunnerRegistration | undefined>;
}

export class AntigravityAudioRunnerRegistry extends Context.Service<
  AntigravityAudioRunnerRegistry,
  AntigravityAudioRunnerRegistryShape
>()("t3/fork/voiceMessage/audioTranscriberRegistry/AntigravityAudioRunnerRegistry") {
  static readonly layer = Layer.effect(
    AntigravityAudioRunnerRegistry,
    Effect.gen(function* () {
      const current = yield* Ref.make<AntigravityAudioRunnerRegistration | undefined>(undefined);
      return {
        register: (registration) =>
          Effect.acquireRelease(Ref.set(current, registration), () =>
            Ref.update(current, (active) => (active === registration ? undefined : active)),
          ),
        get: Ref.get(current),
      } satisfies AntigravityAudioRunnerRegistryShape;
    }),
  );
}
