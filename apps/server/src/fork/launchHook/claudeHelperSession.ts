import type { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";

import { readClaudeUserSettings } from "../../provider/Drivers/ClaudeSkills.ts";
import {
  acquireEphemeralLaunchHookSession,
  applyLaunchHookClaudeEnvironment,
  claudeHostEnvironment,
} from "./launchHook.ts";

/** One short Claude process, on the launch hook's account when `environment` names a hook. */
export const makeClaudeHelperSession = Effect.fn("makeClaudeHelperSession")(function* (input: {
  readonly settings: ClaudeSettings;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly model: string;
}) {
  const session = yield* acquireEphemeralLaunchHookSession({
    provider: "claude",
    cwd: input.cwd,
    env: input.environment,
    model: input.model,
  });
  return {
    spawnOptions: {
      env: applyLaunchHookClaudeEnvironment(input.environment, session),
      session,
    },
    /** The user settings that the process loads. */
    userSettings: readClaudeUserSettings(
      session === undefined ? input.settings : { homePath: "" },
      input.cwd,
      claudeHostEnvironment(input.environment, session),
    ),
  };
});
