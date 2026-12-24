import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../../processRunner.ts";

export interface CommandCheckCallerContext {
  readonly environmentId: EnvironmentId;
  readonly sessionId: string;
  readonly runId: RunId | null;
  readonly providerInstanceId: ProviderInstanceId;
  readonly provider: ProviderDriverKind | null;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly subagent: boolean;
}

const CommandCheckResponse = Schema.Struct({
  decision: Schema.Literals(["allow", "deny"]),
  reason: Schema.optional(Schema.NullOr(Schema.String)),
});

const encodeRequestJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeResponseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(CommandCheckResponse));

export class CommandCheckDeniedError extends Schema.TaggedError<CommandCheckDeniedError>()(
  "CommandCheckDeniedError",
  {
    reason: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.reason === undefined
      ? "Command blocked by host command-check hook."
      : `Command blocked by host command-check hook: ${this.reason}`;
  }
}

export class CommandCheckHookError extends Schema.TaggedError<CommandCheckHookError>()(
  "CommandCheckHookError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const invalidResponse = () =>
  new CommandCheckHookError({
    message: "Host command-check hook returned an invalid response; refusing to start command.",
  });

export const makeCommandCheck = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.make();

  return Effect.fn("BackgroundJobService.checkCommand")(function* (input: {
    readonly tool?: "t3_background_job_start" | "bash" | undefined;
    readonly threadId: ThreadId;
    readonly command: string;
    readonly cwd: string;
    readonly caller: CommandCheckCallerContext;
  }) {
    const hook = env.T3CODE_COMMAND_CHECK_HOOK;
    if (hook === undefined) return input.cwd;

    const timeoutMs = Number(env.T3CODE_COMMAND_CHECK_HOOK_TIMEOUT_MS ?? 10_000);
    if (
      !path.isAbsolute(hook) ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > 120_000
    ) {
      return yield* new CommandCheckHookError({
        message: "Host command-check hook configuration is invalid; refusing to start command.",
      });
    }
    const cwd = yield* fs.realPath(input.cwd).pipe(
      Effect.mapError(
        (cause) =>
          new CommandCheckHookError({
            cause,
            message: `Could not resolve working directory: ${input.cwd}`,
          }),
      ),
    );
    const request = {
      v: 1,
      tool: input.tool ?? "t3_background_job_start",
      ...input.caller,
      threadId: input.threadId,
      command: input.command,
      cwd,
    };
    const json = yield* encodeRequestJson(request).pipe(
      Effect.mapError(
        (cause) =>
          new CommandCheckHookError({
            message:
              "Could not send request to host command-check hook; refusing to start command.",
            cause,
          }),
      ),
    );
    const result = yield* runner
      .run({
        command: hook,
        args: [],
        cwd,
        stdin: json + "\n",
        timeout: timeoutMs,
        maxOutputBytes: 64 * 1024,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new CommandCheckHookError({
              cause: error,
              message: {
                ProcessSpawnError:
                  "Could not start host command-check hook; refusing to start command.",
                ProcessStdinError:
                  "Could not send request to host command-check hook; refusing to start command.",
                ProcessReadError:
                  "Could not read response from host command-check hook; refusing to start command.",
                ProcessOutputLimitError:
                  "Host command-check hook output exceeded limit; refusing to start command.",
                ProcessTimeoutError: `Host command-check hook timed out after ${timeoutMs}ms; refusing to start command.`,
              }[error._tag],
            }),
        ),
      );
    if (result.code !== 0) {
      return yield* new CommandCheckHookError({
        message: `Host command-check hook exited with status ${result.code ?? "unknown"}; refusing to start command.`,
      });
    }
    if (result.stdoutInvalidUtf8) return yield* invalidResponse();
    const response = yield* decodeResponseJson(result.stdout, { onExcessProperty: "error" }).pipe(
      Effect.mapError(invalidResponse),
    );
    if (response.decision === "deny") {
      const reason = response.reason?.trim().slice(0, 500);
      return yield* new CommandCheckDeniedError(reason ? { reason } : {});
    }
    return cwd;
  });
});
