import { ProjectId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  LogicalRunnerName,
  MAX_SUBSCRIPTION_IDLE_MINUTES,
  MAX_SUBSCRIPTION_TURNS,
  MIN_SUBSCRIPTION_IDLE_MINUTES,
  MIN_SUBSCRIPTION_TURNS,
  RUNNER_BOARD_TOOL_NAME,
  RUNNER_CREATE_TOOL_NAME,
  RUNNER_POST_TOOL_NAME,
  RUNNER_REMOVE_TOOL_NAME,
  RUNNER_UPDATE_TOOL_NAME,
} from "@t3tools/contracts/fork/logicalSession";
import { VOICE_SPEAK_TOOL_NAME } from "@t3tools/contracts/fork/spokenCall";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpModelSelection,
} from "@t3tools/contracts/orchestratorMcp";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { SPOKEN_CALL_SILENT_REPLY } from "@t3tools/shared/fork/liveVoicePrompt";
import { SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import { providerOptionDescriptors, refuseAgentModePick } from "../../mcp/delegatedTaskModes.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as OrchestrationMcp from "../../mcp/OrchestratorMcpService.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { nonSubagentThreadsOnly } from "../subagentSendToUserGuard.ts";
import { VoiceDuplexService } from "../voiceDuplex/VoiceDuplexService.ts";
import type { LogicalRunnerError } from "./logicalRunners.ts";

const MAX_TASK_LENGTH = 20_000;
const MAX_POST_LENGTH = 8_000;

/** The turn that adds the first runner began without the rules for a chat with runners. */
const SPEAK_THROUGH_TOOLS = `From now on, also in this turn, speak to the user only with \`${SEND_TO_USER_TOOL_NAME}\`, or \`${VOICE_SPEAK_TOOL_NAME}\` when a voice note asks for it. End the turn with only \`${SPOKEN_CALL_SILENT_REPLY}\`.`;

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProviderRegistry.ProviderRegistry,
];

const CreateRunnerTool = Tool.make(RUNNER_CREATE_TOOL_NAME, {
  description:
    "Add an agent (a runner) that works beside you in this chat and talks to the user itself. Use it for unrelated work the user wants to follow in one window; use delegate_task when you need the result.",
  parameters: Schema.Struct({
    name: LogicalRunnerName,
    task: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_TASK_LENGTH)),
    projectId: Schema.optional(
      ProjectId.annotate({ description: "Defaults to this chat's project and checkout." }),
    ),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    receivesUserMessages: Schema.optional(
      Schema.Boolean.annotate({
        description: "Wake it with every user message, as you are. Default false.",
      }),
    ),
    canManageRunners: Schema.optional(
      Schema.Boolean.annotate({ description: "Defaults to receivesUserMessages." }),
    ),
  }),
  success: Schema.Struct({ name: Schema.String, threadId: ThreadId, message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Add a runner")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, nonSubagentThreadsOnly);

const UpdateRunnerTool = Tool.make(RUNNER_UPDATE_TOOL_NAME, {
  description:
    "Update a runner's model for upcoming turns (switching providers requires the runner to be idle) or its direct user-message subscription lease. Omit `name` to update yourself.",
  parameters: Schema.Struct({
    name: Schema.optional(LogicalRunnerName),
    modelSelection: Schema.optional(OrchestratorMcpModelSelection),
    subscribed: Schema.optional(
      Schema.Boolean.annotate({
        description: "Subscribe to direct user messages for a lease, or false to unsubscribe now.",
      }),
    ),
    turns: Schema.optional(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(MIN_SUBSCRIPTION_TURNS),
        Schema.isLessThanOrEqualTo(MAX_SUBSCRIPTION_TURNS),
      ).annotate({ description: "Complete user turns for the lease (1-20, default 3)." }),
    ),
    idleMinutes: Schema.optional(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(MIN_SUBSCRIPTION_IDLE_MINUTES),
        Schema.isLessThanOrEqualTo(MAX_SUBSCRIPTION_IDLE_MINUTES),
      ).annotate({ description: "Idle timeout in minutes for the lease (1-120, default 25)." }),
    ),
  }),
  success: Schema.Struct({ name: Schema.String, message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Update a runner")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, nonSubagentThreadsOnly);

const RemoveRunnerTool = Tool.make(RUNNER_REMOVE_TOOL_NAME, {
  description: "Stop a runner and remove it from this chat. Its thread is archived.",
  parameters: Schema.Struct({ name: LogicalRunnerName }),
  success: Schema.Struct({ message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Remove a runner")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, nonSubagentThreadsOnly);

const PostTool = Tool.make(RUNNER_POST_TOOL_NAME, {
  description:
    "Post on the board this chat's runners share. The user does not see it. Only runners in mentions are woken.",
  parameters: Schema.Struct({
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_POST_LENGTH)),
    mentions: Schema.optional(Schema.Array(LogicalRunnerName)),
  }),
  success: Schema.Struct({ message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Post to runners")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, nonSubagentThreadsOnly);

const BoardTool = Tool.make(RUNNER_BOARD_TOOL_NAME, {
  description: "Read this chat's runners and their latest posts.",
  parameters: Tool.EmptyParams,
  success: Schema.Struct({
    runners: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        running: Schema.Boolean,
        receivesUserMessages: Schema.Boolean,
        subscribedUntilTurn: Schema.optional(Schema.Number),
        subscribedUntilAt: Schema.optional(Schema.String),
        canManageRunners: Schema.Boolean,
        model: Schema.optional(Schema.String),
        task: Schema.optional(Schema.String),
      }),
    ),
    posts: Schema.Array(
      Schema.Struct({
        from: Schema.String,
        text: Schema.String,
        mentions: Schema.Array(Schema.String),
        at: Schema.String,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read the runner board")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, nonSubagentThreadsOnly);

export const LogicalRunnerToolkit = Toolkit.make(
  CreateRunnerTool,
  UpdateRunnerTool,
  RemoveRunnerTool,
  PostTool,
  BoardTool,
);

export const validateRunnerModelSelection = Effect.fn(
  "LogicalRunnerTools.validateRunnerModelSelection",
)(function* (
  providers: ReadonlyArray<ServerProvider>,
  modelSelection: ModelSelection,
  callerRuntimeMode: RuntimeMode,
  held: ModelSelection | undefined,
): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
  const provider = providers.find(
    (candidate) => candidate.instanceId === modelSelection.instanceId,
  );
  if (provider === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Unknown provider instance \`${modelSelection.instanceId}\`. Call orchestrator_capabilities to list available providers and models.`,
    });
  }
  if (!provider.enabled) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Provider instance \`${modelSelection.instanceId}\` is disabled.`,
    });
  }
  const optionCatalogModel = OrchestrationMcp.modelCatalogSwitchedByOptions(
    provider,
    modelSelection.model,
    modelSelection.options,
  );
  if (optionCatalogModel === undefined) {
    yield* OrchestrationMcp.requireAdvertisedModel(provider, modelSelection.model);
  }
  const options = yield* OrchestrationMcp.validateModelOptions(
    provider,
    modelSelection.model,
    modelSelection.options,
    optionCatalogModel,
  );
  yield* refuseAgentModePick({
    callerRuntimeMode,
    picked: options,
    descriptors: providerOptionDescriptors(provider),
    held: held?.instanceId === modelSelection.instanceId ? held.options : undefined,
  });
  return options === undefined || options === modelSelection.options
    ? modelSelection
    : { ...modelSelection, options };
});

const callerOf = Effect.fn("LogicalRunnerTools.callerOf")(function* (toolName: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const { thread } = yield* McpInvocationContext.requireThreadScope(scope, toolName);
  return { callerThreadId: thread.threadId };
});

const toFailure = (error: LogicalRunnerError) =>
  new OrchestratorMcpFailure({
    code: error.refused ? "invalid_request" : "orchestration_error",
    message: error.message,
  });

const named = (names: ReadonlyArray<string>) => names.map((name) => `\`${name}\``).join(", ");

export const layerHandlers = McpToolAccess.toLayer(
  LogicalRunnerToolkit,
  Effect.gen(function* () {
    const { runners } = yield* VoiceDuplexService;
    return {
      [RUNNER_CREATE_TOOL_NAME]: McpToolAccess.startsThreads(
        () => ({}),
        (params, modes) =>
          Effect.gen(function* () {
            const caller = yield* callerOf(RUNNER_CREATE_TOOL_NAME);
            let modelSelection = params.modelSelection;
            if (modelSelection !== undefined) {
              const [providers, callerShell] = yield* Effect.all([
                (yield* ProviderRegistry.ProviderRegistry).getProviders,
                (yield* ThreadManagementService.ThreadManagementService)
                  .getThreadShell(caller.callerThreadId)
                  .pipe(Effect.orElseSucceed(() => null)),
              ]);
              modelSelection = yield* validateRunnerModelSelection(
                providers,
                modelSelection,
                modes.runtimeMode,
                callerShell?.modelSelection,
              );
            }
            const created = yield* runners
              .create({
                ...caller,
                ...params,
                modelSelection,
                name: params.name.toLowerCase(),
                modes,
              })
              .pipe(Effect.mapError(toFailure));
            return { ...created, message: SPEAK_THROUGH_TOOLS };
          }),
        { refused: "add runners in this environment" },
      ),
      [RUNNER_UPDATE_TOOL_NAME]: McpToolAccess.actsAsCaller((params, _, limits) =>
        Effect.gen(function* () {
          const caller = yield* callerOf(RUNNER_UPDATE_TOOL_NAME);
          let modelSelection = params.modelSelection;
          if (modelSelection !== undefined) {
            const [providers, callerShell] = yield* Effect.all([
              (yield* ProviderRegistry.ProviderRegistry).getProviders,
              (yield* ThreadManagementService.ThreadManagementService)
                .getThreadShell(caller.callerThreadId)
                .pipe(Effect.orElseSucceed(() => null)),
            ]);
            modelSelection = yield* validateRunnerModelSelection(
              providers,
              modelSelection,
              limits.runtimeMode,
              callerShell?.modelSelection,
            );
          }
          return yield* runners
            .update({
              ...caller,
              ...(params.name === undefined ? {} : { name: params.name.toLowerCase() }),
              ...(modelSelection === undefined ? {} : { modelSelection }),
              ...(params.subscribed === undefined ? {} : { subscribed: params.subscribed }),
              ...(params.turns === undefined ? {} : { turns: params.turns }),
              ...(params.idleMinutes === undefined ? {} : { idleMinutes: params.idleMinutes }),
            })
            .pipe(Effect.provideService(DispatchModeLimit, limits), Effect.mapError(toFailure));
        }),
      ),
      [RUNNER_REMOVE_TOOL_NAME]: McpToolAccess.actsAsCaller(({ name }) =>
        Effect.gen(function* () {
          const caller = yield* callerOf(RUNNER_REMOVE_TOOL_NAME);
          yield* runners
            .remove({ ...caller, name: name.toLowerCase() })
            .pipe(Effect.mapError(toFailure));
          return { message: `Removed ${named([name])}.` };
        }),
      ),
      [RUNNER_POST_TOOL_NAME]: McpToolAccess.actsAsCaller(({ text, mentions = [] }, _, limits) =>
        Effect.gen(function* () {
          const caller = yield* callerOf(RUNNER_POST_TOOL_NAME);
          const { unreached } = yield* runners
            .post({ ...caller, text, mentions: mentions.map((name) => name.toLowerCase()) })
            .pipe(
              // A runner with broader access than the caller's is not woken.
              Effect.provideService(DispatchModeLimit, limits),
              Effect.mapError(toFailure),
            );
          return {
            message:
              unreached.length === 0
                ? "Posted. The user does not see it."
                : `Posted, but these runners could not be woken: ${named(unreached)}.`,
          };
        }),
      ),
      [RUNNER_BOARD_TOOL_NAME]: McpToolAccess.readsAsCaller(() =>
        Effect.gen(function* () {
          const caller = yield* callerOf(RUNNER_BOARD_TOOL_NAME);
          return yield* runners.board(caller).pipe(Effect.mapError(toFailure));
        }),
      ),
    };
  }),
);
