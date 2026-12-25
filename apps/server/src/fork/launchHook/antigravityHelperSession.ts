import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  readAntigravityRuntimeState,
  removeAntigravityRuntimeSessionFiles,
  type AntigravityRuntimeState,
} from "../antigravityCliRuntime/antigravityCliRuntime.ts";
import {
  LaunchHookSessionContext,
  acquireEphemeralLaunchHookSession,
  launchHookAntigravityRuntimeState,
} from "./launchHook.ts";

type AcpRuntime = AcpSessionRuntime.AcpSessionRuntime["Service"];

/**
 * One short Antigravity session in a temporary `cwd`, on the launch hook's account when `environment`
 * names a hook. Closing the scope removes the session's files, so open its runtime in this scope or
 * a child of it: the process must be gone first.
 */
export const makeAntigravityHelperSession = Effect.fn("makeAntigravityHelperSession")(
  function* (input: {
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv | undefined;
    readonly model?: string | undefined;
    /** Where the runtime keeps its state when the hook does not choose. */
    readonly runtimeState: Effect.Effect<AntigravityRuntimeState>;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const launchHookSession = yield* acquireEphemeralLaunchHookSession({
      provider: "agy",
      cwd: input.cwd,
      env: input.environment,
      model: input.model,
    });
    const runtimeState =
      launchHookSession === undefined
        ? input.runtimeState
        : Effect.succeed(launchHookAntigravityRuntimeState(launchHookSession));
    let runtime: Pick<AcpRuntime, "start"> | undefined;
    let sessionId: string | undefined;
    yield* Effect.addFinalizer(() => {
      const boundState = readAntigravityRuntimeState(runtime);
      return removeAntigravityRuntimeSessionFiles({
        runtimeState: boundState === undefined ? runtimeState : Effect.succeed(boundState),
        sessionId,
        cwd: input.cwd,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    });

    return {
      runtimeState,
      open: <R extends Pick<AcpRuntime, "start">, E, C>(makeRuntime: Effect.Effect<R, E, C>) =>
        makeRuntime.pipe(
          Effect.provideService(LaunchHookSessionContext, launchHookSession),
          Effect.map((opened) => {
            runtime = opened;
            return {
              ...opened,
              start: (): ReturnType<AcpRuntime["start"]> =>
                opened.start().pipe(
                  Effect.tap((started) =>
                    Effect.sync(() => {
                      sessionId = started.sessionId;
                    }),
                  ),
                ),
            };
          }),
        ),
    };
  },
);
