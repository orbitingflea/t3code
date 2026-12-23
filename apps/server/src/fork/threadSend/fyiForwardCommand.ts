import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const FYI_FORWARD_COMMAND_ENV = "T3CODE_FYI_FORWARD_COMMAND";

/** Captured at server boot from `T3CODE_FYI_FORWARD_COMMAND` before stripping `process.env`. */
export const FyiForwardCommand = Context.Reference<string | undefined>(
  "t3/fork/threadSend/FyiForwardCommand",
  { defaultValue: () => undefined },
);

/** Captures the trimmed forwarder command and strips every case-variant key from `env`. */
export function captureAndStripFyiForwardCommandFromEnv(
  env: NodeJS.ProcessEnv,
): string | undefined {
  let exact: string | undefined;
  let fallback: string | undefined;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() !== FYI_FORWARD_COMMAND_ENV) continue;
    const trimmed = env[key]?.trim();
    if (trimmed) {
      if (key === FYI_FORWARD_COMMAND_ENV) {
        exact = trimmed;
      } else if (fallback === undefined) {
        fallback = trimmed;
      }
    }
    delete env[key];
  }
  return exact ?? fallback;
}

export const captureAndStripFyiForwardCommand = Effect.map(
  HostProcess.Environment,
  captureAndStripFyiForwardCommandFromEnv,
);
