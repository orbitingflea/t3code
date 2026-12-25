import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  NodeId,
  PositiveInt,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { assertNotLinked } from "../../mcp/linkOrigin.ts";
import { assertFullAccess, loadCaller } from "../../mcp/threadAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { unifiedBashOnly, legacyBackgroundStartOnly } from "./BashAccess.ts";
import { BackgroundJobService } from "./BackgroundJobService.ts";
import type { CommandCheckCallerContext } from "./CommandCheckHook.ts";

const commandDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProjectService.ProjectService,
  FileSystem.FileSystem,
  ProviderRegistry,
  BackgroundJobService,
] as const;

const BashTool = Tool.make("bash", {
  description: "Run shell command. wait 30s (0=background), wakes on exit; timeout 1800s.",
  parameters: Schema.Struct({
    command: TrimmedNonEmptyString,
    cwd: Schema.optional(TrimmedNonEmptyString),
    wait: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
    timeout: Schema.optional(PositiveInt),
    memoryMiB: Schema.optional(PositiveInt),
  }),
  success: Schema.String,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [...commandDependencies],
})
  .annotate(Tool.Title, "Run shell command")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
  .annotate(McpSchema.EnabledWhen, unifiedBashOnly);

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
  dependencies: [...commandDependencies],
})
  .annotate(Tool.Title, "Start background job")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, legacyBackgroundStartOnly);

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
      description: "Job id from bash or t3_background_job_start.",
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
  BashTool,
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

const mapJobError = (error: { readonly _tag: string; readonly message: string }) =>
  new OrchestratorMcpFailure({
    code:
      error._tag === "CommandCheckDeniedError"
        ? "capability_denied"
        : error._tag === "CommandCheckHookError"
          ? "orchestration_error"
          : "invalid_request",
    message: error.message,
  });

const prepareCommandLaunch = Effect.fn("BackgroundJobTools.prepareCommandLaunch")(
  function* (input: {
    readonly tool: "bash" | "t3_background_job_start";
    readonly action: string;
    readonly cwd?: string | undefined;
  }) {
    const caller = yield* loadCaller();
    const threadScope = yield* McpInvocationContext.requireThreadScope(caller.scope, input.tool);
    // Same link fence as project setup scripts: refuse threads started by below-full-access links.
    yield* assertNotLinked(caller, input.action);
    if (
      caller.scope.runtimeModeCeiling !== undefined &&
      caller.scope.runtimeModeCeiling !== "full-access"
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `Only full-access, non-plan threads can ${input.action}. This environment caps runtime mode at ${caller.scope.runtimeModeCeiling}.`,
      });
    }
    yield* assertFullAccess(
      caller,
      `Only full-access, non-plan threads can ${input.action}. This thread is in ${caller.limits.runtimeMode}/${caller.limits.interactionMode}.`,
    );
    const cwd =
      input.cwd !== undefined
        ? input.cwd
        : caller.caller !== undefined
          ? yield* resolveDefaultCwd(caller.caller)
          : yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Could not resolve a working folder for this thread. Pass `cwd` explicitly.",
            });
    const registry = yield* ProviderRegistry;
    const providers = yield* registry.getProviders;
    const { providerInstanceId, providerSessionId, subagent } = threadScope.thread;
    const commandCaller: CommandCheckCallerContext = {
      environmentId: threadScope.environmentId,
      sessionId: providerSessionId,
      runId: caller.caller?.activeRunId ?? null,
      providerInstanceId,
      provider: providers.find((p) => p.instanceId === providerInstanceId)?.driver ?? null,
      runtimeMode: caller.limits.runtimeMode,
      interactionMode: caller.limits.interactionMode,
      subagent: subagent === true,
    };
    return {
      threadId: threadScope.thread.threadId,
      cwd,
      caller: commandCaller,
      thread: caller.caller,
      scope: caller.scope,
    };
  },
);

const resolveBackgroundRunId = Effect.fn("BackgroundJobTools.resolveBackgroundRunId")(function* (
  threadId: ThreadId,
  thread: NonNullable<Effect.Success<ReturnType<typeof loadCaller>>["caller"]> | undefined,
  providerInstanceId: CommandCheckCallerContext["providerInstanceId"],
) {
  const candidates = (thread?.pendingBackgroundTasks ?? []).filter(
    (task) => task.kind === "subagent" && task.providerInstanceId === providerInstanceId,
  );
  if (candidates.length === 0) return thread?.latestRunId;
  const subagentIds = candidates.flatMap((task) => {
    const trimmed = task.taskId.trim();
    return trimmed.length > 0 ? [NodeId.make(trimmed)] : [];
  });
  const appOwnedIds =
    subagentIds.length === 0
      ? new Set<string>()
      : yield* (yield* ThreadManagementService.ThreadManagementService)
          .getThreadRecords(threadId, ["subagents"], { subagentIds })
          .pipe(
            Effect.map(
              ({ subagents }) =>
                new Set(
                  subagents
                    .filter((subagent) => subagent.origin === "app_owned")
                    .map((subagent) => String(subagent.id)),
                ),
            ),
            Effect.tapError((error) =>
              Effect.logWarning("background-jobs.resolve-owner-subagents-failed", {
                threadId,
                error,
              }),
            ),
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Could not read thread subagents to resolve background job owner.",
                }),
            ),
          );
  const nativeSubagents = candidates.filter((task) => !appOwnedIds.has(task.taskId));
  if (nativeSubagents.length === 0) return thread?.latestRunId;
  const runIds = new Set(nativeSubagents.map((task) => task.runId));
  if (runIds.size > 1 || (nativeSubagents.length > 1 && runIds.has(undefined))) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "Cannot determine which run owns this background job because pending subagents from multiple runs share this provider session.",
    });
  }
  const [ownerRunId] = runIds;
  return ownerRunId ?? thread?.latestRunId;
});

const handlers = {
  bash: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const launch = yield* prepareCommandLaunch({
        tool: "bash",
        action: "run shell commands",
        cwd: input.cwd,
      });
      if (!launch.scope.capabilities.has("bash")) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "The bash tool is not enabled for this session.",
        });
      }
      const jobs = yield* BackgroundJobService;
      return yield* jobs
        .bash({
          threadId: launch.threadId,
          command: input.command,
          cwd: launch.cwd,
          wait: input.wait,
          timeout: input.timeout,
          memoryMiB: input.memoryMiB,
          caller: launch.caller,
        })
        .pipe(Effect.mapError(mapJobError));
    }),
  ),
  t3_background_job_start: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const launch = yield* prepareCommandLaunch({
        tool: "t3_background_job_start",
        action: "start server background jobs",
        cwd: input.cwd,
      });
      if (launch.scope.capabilities.has("bash"))
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Use the T3 `bash` tool for shell commands.",
        });
      const jobs = yield* BackgroundJobService;
      const backgroundRunId =
        launch.caller.runId === null
          ? yield* resolveBackgroundRunId(
              launch.threadId,
              launch.thread,
              launch.caller.providerInstanceId,
            )
          : undefined;
      return yield* jobs
        .start({
          threadId: launch.threadId,
          command: input.command,
          cwd: launch.cwd,
          name: input.name,
          caller: launch.caller,
          ...(backgroundRunId === undefined ? {} : { backgroundRunId }),
        })
        .pipe(Effect.mapError(mapJobError));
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
                code:
                  error._tag === "BackgroundJobNotFoundError"
                    ? "task_not_found"
                    : "orchestration_error",
                message: error.message,
              }),
          ),
        );
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof BackgroundJobToolkit.tools>;

export const layerHandlers = McpToolAccess.toLayer(BackgroundJobToolkit, handlers);
