import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { AntigravityAuthMethod } from "@t3tools/contracts/settings";
import { AGENT_BASE_DIR_ENV } from "../agentEnvironment.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { resolveAntigravityUserHome } from "../../provider/Drivers/AntigravitySkills.ts";
import type { AntigravityExecutable } from "../../provider/AntigravityInstallation.ts";
import {
  antigravityRuntimeState,
  bindAntigravityRuntimeState,
  makeAntigravityAccountTracking,
} from "../antigravityCliRuntime/antigravityCliRuntime.ts";
import {
  LaunchHookSessionContext,
  applyLaunchHookAntigravitySpawn,
  isLaunchHookEnabled,
  launchHookAntigravityRuntimeState,
} from "./launchHook.ts";

/** Tells the user's agent hooks not to queue work that reads the session after it ends. */
const AUTOMATED_SESSION_ENV = "AGENTKIT_AUTOMATED";

/** A thread's own variables win over T3's base directory, which wins over the provider's. */
export const antigravitySpawnEnvironment = (
  processEnvironment: NodeJS.ProcessEnv,
  baseDir: string,
  threadEnvironment: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv => ({
  ...processEnvironment,
  [AGENT_BASE_DIR_ENV]: baseDir,
  ...threadEnvironment,
});

/**
 * Applies the launch hook in context to one spawn. `bind` records on the spawned runtime where it
 * keeps its state and how to tell that its account changed.
 */
export const makeAntigravitySpawnPreparer = Effect.fn("makeAntigravitySpawnPreparer")(
  function* (options: {
    readonly profileDirectory: string;
    readonly authMethod: AntigravityAuthMethod;
  }) {
    const digest = yield* Digest.Digest;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const launchHookEnabled = isLaunchHookEnabled(yield* HostProcess.Environment);

    return Effect.fn("prepareAntigravitySpawn")(function* (input: {
      readonly executable: AntigravityExecutable;
      readonly spawn: AcpSessionRuntime.AcpSpawnInput;
      readonly baseEnv: NodeJS.ProcessEnv;
      readonly cwd: string;
      /** False for a short helper session, whose files are gone once it ends. */
      readonly threadSession: boolean;
    }) {
      const launchHookSession = yield* LaunchHookSessionContext;
      const spawn = applyLaunchHookAntigravitySpawn(
        input.threadSession
          ? input.spawn
          : { ...input.spawn, env: { ...input.spawn.env, [AUTOMATED_SESSION_ENV]: "1" } },
        input.baseEnv,
        launchHookSession,
      );
      const state =
        launchHookSession === undefined
          ? antigravityRuntimeState(input.executable, {
              profileDirectory: options.profileDirectory,
              userHome: path.resolve(
                input.cwd,
                resolveAntigravityUserHome(platform, spawn.env ?? input.baseEnv, homeDirectory),
              ),
              path,
            })
          : launchHookAntigravityRuntimeState(launchHookSession);
      const { accountChanged, sharedProcessAccount } = yield* makeAntigravityAccountTracking({
        enabled: input.threadSession && !launchHookEnabled && launchHookSession === undefined,
        spawnState: state,
        authMethod: options.authMethod,
        environment: spawn.env ?? input.baseEnv,
        digest,
        fileSystem,
        path,
      });
      return {
        spawn,
        sharedProcessAccount,
        bind: (runtime: AcpSessionRuntime.AcpSessionRuntime["Service"]) =>
          bindAntigravityRuntimeState({ ...runtime, accountChanged }, state),
      };
    });
  },
);
