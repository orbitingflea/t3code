import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { assertNotLinked } from "../../mcp/linkOrigin.ts";
import { loadCaller } from "../../mcp/threadAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { BackgroundJobService } from "./BackgroundJobService.ts";

const BackgroundJobStartTool = Tool.make("t3_background_job_start", {
  description:
    "Start a server-owned background shell command that outlives this agent session and wakes this thread on exit. Read its output from the returned logPath.",
  parameters: Schema.Struct({
    command: TrimmedNonEmptyString.annotate({
      description: "Shell command to run in the background.",
    }),
    cwd: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Working folder. Defaults to the thread worktree or project root.",
      }),
    ),
    name: Schema.optional(
      TrimmedNonEmptyString.check(Schema.isMaxLength(120)).annotate({
        description: "Short label shown while waiting and on completion.",
      }),
    ),
  }),
  success: Schema.Struct({
    id: Schema.String,
    logPath: Schema.String,
    cwd: Schema.String,
    startedAt: Schema.String,
    survivesRestart: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    FileSystem.FileSystem,
    ProviderRegistry,
    BackgroundJobService,
  ],
})
  .annotate(Tool.Title, "Start background job")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BackgroundJobListTool = Tool.make("t3_background_job_list", {
  description:
    "List server-owned background jobs for this thread, with status, exit code, and log path.",
  success: Schema.Struct({
    jobs: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.optional(Schema.String),
        command: Schema.String,
        cwd: Schema.String,
        status: Schema.Literals(["running", "completed", "failed", "stopped", "unknown"]),
        startedAt: Schema.String,
        finishedAt: Schema.optional(Schema.String),
        exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
        logPath: Schema.String,
        delivered: Schema.Boolean,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, BackgroundJobService],
})
  .annotate(Tool.Title, "List background jobs")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const BackgroundJobStopTool = Tool.make("t3_background_job_stop", {
  description: "Stop a running server-owned background job started by this thread.",
  parameters: Schema.Struct({
    id: TrimmedNonEmptyString.annotate({
      description: "Job id returned by t3_background_job_start.",
    }),
  }),
  success: Schema.Struct({
    id: Schema.String,
    status: Schema.Literals(["stopped", "already_stopped", "already_exited"]),
    exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
    logPath: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    BackgroundJobService,
  ],
})
  .annotate(Tool.Title, "Stop background job")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const BackgroundJobToolkit = Toolkit.make(
  BackgroundJobStartTool,
  BackgroundJobListTool,
  BackgroundJobStopTool,
);

const isExistingDirectory = Effect.fn("BackgroundJobTools.isExistingDirectory")(function* (
  candidate: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.stat(candidate).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
});

const resolveDefaultCwd = Effect.fn("BackgroundJobTools.resolveDefaultCwd")(function* (
  caller: NonNullable<Effect.Success<ReturnType<typeof loadCaller>>["caller"]>,
) {
  if (caller.worktreePath !== null && (yield* isExistingDirectory(caller.worktreePath))) {
    return caller.worktreePath;
  }
  const projects = yield* ProjectService.ProjectService;
  const project = yield* projects
    .getById(caller.projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isSome(project) && (yield* isExistingDirectory(project.value.workspaceRoot))) {
    return project.value.workspaceRoot;
  }
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Could not resolve a working folder for this thread. Pass `cwd` explicitly.",
  });
});

const handlers = {
  t3_background_job_start: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* loadCaller();
      const threadScope = yield* McpInvocationContext.requireThreadScope(
        caller.scope,
        "t3_background_job_start",
      );
      // Same link fence as project setup scripts: refuse threads started by below-full-access links.
      yield* assertNotLinked(caller, "start server background jobs");
      const cwd =
        input.cwd !== undefined
          ? input.cwd
          : caller.caller !== undefined
            ? yield* resolveDefaultCwd(caller.caller)
            : yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "Could not resolve a working folder for this thread. Pass `cwd` explicitly.",
              });
      const registry = yield* ProviderRegistry;
      const providers = yield* registry.getProviders;
      const { providerInstanceId, providerSessionId, subagent } = threadScope.thread;
      const jobs = yield* BackgroundJobService;
      return yield* jobs
        .start({
          threadId: threadScope.thread.threadId,
          command: input.command,
          cwd,
          name: input.name,
          caller: {
            environmentId: threadScope.environmentId,
            sessionId: providerSessionId,
            runId: caller.caller?.activeRunId ?? null,
            providerInstanceId,
            provider: providers.find((p) => p.instanceId === providerInstanceId)?.driver ?? null,
            runtimeMode: caller.limits.runtimeMode,
            interactionMode: caller.limits.interactionMode,
            subagent: subagent === true,
          },
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code:
                  error._tag === "CommandCheckDeniedError"
                    ? "capability_denied"
                    : error._tag === "CommandCheckHookError"
                      ? "orchestration_error"
                      : "invalid_request",
                message: error.message,
              }),
          ),
        );
    }),
  ),
  t3_background_job_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(
        scope,
        "t3_background_job_list",
      );
      const jobs = yield* BackgroundJobService;
      const listed = yield* jobs.list(threadScope.thread.threadId);
      return { jobs: [...listed] };
    }),
  ),
  t3_background_job_stop: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const caller = yield* loadCaller();
      const threadScope = yield* McpInvocationContext.requireThreadScope(
        caller.scope,
        "t3_background_job_stop",
      );
      yield* assertNotLinked(caller, "stop server background jobs");
      const jobs = yield* BackgroundJobService;
      return yield* jobs
        .stop({
          threadId: threadScope.thread.threadId,
          id: input.id,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "task_not_found",
                message: error.message,
              }),
          ),
        );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof BackgroundJobToolkit.tools>;

export const layerHandlers = McpToolAccess.toLayer(BackgroundJobToolkit, handlers);
