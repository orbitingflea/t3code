import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { AgentScope, type AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import { BackgroundJobPendingWork } from "../fork/backgroundJobs/BackgroundJobPendingWork.ts";
import * as BackgroundJobReactor from "../fork/backgroundJobs/BackgroundJobReactor.ts";
import * as BackgroundJobService from "../fork/backgroundJobs/BackgroundJobService.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const provider: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-17T00:00:00.000Z",
  models: [
    {
      slug: modelSelection.model,
      name: modelSelection.model,
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
};

// Cancellation races with turn completion and checkpoint capture; "recorded" restarts before the Stop outbox runs.
const cancelBackgroundOnlyTask = (
  background: "subagent" | "command",
  {
    cancelAt = "settled",
    remote = false,
  }: {
    readonly remote?: boolean;
    readonly cancelAt?: "settled" | "checkpoint" | "recorded" | "delegate";
  } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`task-cancel-background-${background}`);
      const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
      const interrupted: Array<ReadonlyArray<string> | undefined> = [];
      const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
        instanceId,
        driver,
        model: modelSelection.model,
        cwd,
        capabilities: ClaudeProviderCapabilities,
        turns,
        onInterrupt: ({ providerThread }) =>
          Effect.sync(() => {
            interrupted.push(providerThread.pendingBackgroundTasks?.map((t) => t.taskId));
          }),
      });
      const layerAdapters = ProviderAdapterRegistry.layerSingle(adapter);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-task-cancel-" });
      const databaseLayer = SqlitePersistence.layerFromPath(
        path.join(directory, "state.sqlite"),
      ).pipe(Layer.provide(NodeServices.layer));
      // Migrate the file first, as an existing install's database already is.
      yield* Effect.provide(Effect.void, databaseLayer);
      // Each build is a server on the same database; the second runs startup recovery.
      const makeLayerTest = (restarted: boolean) =>
        OrchestratorMcpService.layer.pipe(
          Layer.provideMerge(
            McpToolkitSupport.makeMcpTestBaseLayer({
              prefix: "t3-task-cancel-native-",
              name: "task-cancel-native-subagent",
              databaseLayer,
              adapterRegistry: layerAdapters,
              providerRegistry: ProviderRegistryMock.layer([provider]),
              recoverOnStartup: restarted,
              environmentDescriptor: descriptorOf(
                EnvironmentId.make("environment:task-cancel"),
                "Task Cancel",
              ),
            }),
          ),
          Layer.fresh,
        );

      const stopped = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const eventSink = yield* EventSink.EventSinkV2;
        const parentThreadId = ThreadId.make("thread:task-cancel-parent");
        // Read the cursor before forking: provider events offered right after a watch can
        // commit before a live-tail subscriber has read its starting sequence.
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          eventSink.latestSequence().pipe(
            Effect.flatMap((afterSequence) =>
              eventSink.stream({ afterSequence }).pipe(
                Stream.map((stored) => stored.event),
                Stream.filter(predicate),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              ),
            ),
          );
        const turnRunning = () =>
          watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:task-cancel"),
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const parentRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-parent"),
          text: "Delegate a review",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);

        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        const childRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Review the change",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        const child = turns.find((entry) => entry.turn.threadId === task.childThreadId)!;
        const childTurn = (yield* orchestrator.getThreadProjection(task.childThreadId!))
          .providerTurns[0]!;

        const now = yield* DateTime.now;
        const subagentId = NodeId.make("node:native-subagent");
        const native = {
          threadId: task.childThreadId!,
          runId: child.turn.runId,
          origin: "provider_native",
          driver,
          providerInstanceId: instanceId,
          providerThreadId: childTurn.providerThreadId,
          childThreadId: null,
          prompt: "Check the tests",
          title: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        } as const;
        const waiting = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === child.turn.runId &&
            event.payload.status === "completed",
        );
        const nativeSubagentEvents = [
          {
            type: "node.updated",
            driver,
            node: {
              id: subagentId,
              threadId: native.threadId,
              runId: native.runId,
              parentNodeId: child.turn.rootNodeId,
              rootNodeId: child.turn.rootNodeId,
              kind: "subagent",
              status: "running",
              countsForRun: false,
              providerThreadId: childTurn.providerThreadId,
              providerTurnId: childTurn.id,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            type: "subagent.updated",
            driver,
            subagent: {
              ...native,
              id: subagentId,
              parentNodeId: child.turn.rootNodeId,
              createdBy: "agent",
              nativeTaskRef: null,
              model: null,
            },
          },
          {
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...native,
              id: TurnItemId.make("turn-item:native-subagent"),
              nodeId: subagentId,
              providerTurnId: childTurn.id,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "subagent",
              subagentId,
            },
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>;
        const shellEvents = [
          {
            type: "provider_thread.updated",
            driver,
            providerThread: {
              ...child.turn.providerThread,
              status: "active",
              pendingBackgroundTasks: [
                { taskId: "bg-sleep", description: "sleep 300", kind: "command", awaited: true },
              ],
              updatedAt: now,
            },
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>;
        const started = yield* watch((event) =>
          background === "subagent"
            ? event.type === "subagent.updated" && event.payload.id === subagentId
            : event.type === "provider-thread.updated" &&
              event.threadId === task.childThreadId &&
              (event.payload.pendingBackgroundTasks?.length ?? 0) > 0,
        );
        // An async question the child asked during its turn, and one no run of this task owns.
        const question = (id: string, nodeId: NodeId) =>
          ({
            type: "runtime_request.updated",
            driver,
            runtimeRequest: {
              id: RuntimeRequestId.make(id),
              nodeId,
              providerTurnId: childTurn.id,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          }) satisfies ProviderAdapter.ProviderAdapterEvent;
        for (const event of [
          question("request:owned", child.turn.rootNodeId),
          question("request:unrelated", NodeId.make("node:unrelated")),
          ...(background === "subagent" ? nativeSubagentEvents : shellEvents),
        ]) {
          yield* Queue.offer(child.events, event);
        }
        yield* Fiber.join(started);
        if (remote) {
          yield* orchestrator.dispatch({
            type: "delegated_task.remote.request",
            commandId: CommandId.make("remote-descendant"),
            parentThreadId: task.childThreadId!,
            parentRunId: child.turn.runId,
            parentNodeId: child.turn.rootNodeId,
            task: "Work in a linked environment",
            driver,
            modelSelection,
            remoteChild: {
              environmentId: EnvironmentId.make("environment:remote-descendant"),
              threadId: ThreadId.make("thread:remote-descendant"),
              label: "Remote",
            },
          });
        }
        for (const event of [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...childTurn, status: "completed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: childTurn.providerThreadId,
            providerTurnId: childTurn.id,
            runOrdinal: child.turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) {
          yield* Queue.offer(child.events, event);
        }
        yield* Fiber.join(waiting);
        if (cancelAt !== "checkpoint" && cancelAt !== "recorded") yield* worker.drain();

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:task-cancel"),
          requestNamespace: "provider-session:task-cancel",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:task-cancel",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        if (cancelAt === "delegate") {
          // The child's run settled while its native subagent still runs, and that subagent delegates.
          const childScope: McpInvocationScope = {
            ...scope,
            thread: { ...scope.thread!, threadId: task.childThreadId! },
          };
          const delegated = yield* service.delegateTask(childScope, { task: "Reply OK." });
          assert.equal(delegated.status, "starting");
          return undefined;
        }
        const before = yield* service.taskStatus(scope, task.id);
        assert.equal(before.status, "running");
        // The child's run completes when its turn ends, before its checkpoint capture runs.
        assert.equal(before.workState, "waiting_for_children");

        const parentTask = Effect.map(orchestrator.getThreadProjection(parentThreadId), (parent) =>
          parent.subagents.find((entry) => entry.id === task.id),
        );
        if (cancelAt === "recorded") {
          const commandId = CommandId.make("stop-recorded");
          yield* orchestrator.cancelDelegatedTask({
            parentThreadId,
            taskId: task.id,
            command: {
              type: "thread.stop",
              commandId,
              threadId: task.childThreadId!,
              stopDelegatedTasks: false,
            },
            stopDescendants: () => Effect.void,
          });
          const committed = yield* eventSink.readByCommandId({ commandId }).pipe(Stream.runCollect);
          assert.isTrue(
            committed.some(
              ({ event }) =>
                event.type === "subagent.updated" && event.payload.cancelledRunId !== undefined,
            ),
          );
          assert.isTrue(
            committed.some(
              ({ event }) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "run_interrupt_request",
            ),
          );
          // The child's turn already ended, so the cancel settles its finished run in this commit.
          assert.equal((yield* parentTask)?.status, "interrupted");
          return { scope, taskId: task.id, settled: undefined };
        }
        // Settling the task ends the async question it left, after its own row.
        const settled = yield* watch(
          (event) =>
            event.type === "runtime-request.updated" &&
            event.payload.id === "request:owned" &&
            event.payload.status === "resolved",
        );
        const cancelled = yield* service.cancelTask(scope, {
          taskId: task.id,
          clientRequestId: "cancel-task",
        });
        assert.equal(cancelled.status, "cancel_requested");
        assert.equal((yield* parentTask)?.cancelledRunId, child.turn.runId);
        yield* worker.drain();
        const owned = Effect.map(orchestrator.getThreadProjection(task.childThreadId!), (child) =>
          child.runtimeRequests.find((request) => request.id === "request:owned"),
        );
        // task_cancel settles a finished turn itself; a running one settles when it ends.
        if ((yield* owned)?.status !== "resolved") yield* Fiber.join(settled);

        const childAfter = yield* orchestrator.getThreadProjection(task.childThreadId!);
        const nativeStatus = background === "subagent" ? "interrupted" : undefined;
        assert.equal(
          childAfter.subagents.find((entry) => entry.id === subagentId)?.status,
          nativeStatus,
        );
        assert.equal(
          childAfter.nodes.find((entry) => entry.id === subagentId)?.status,
          nativeStatus,
        );
        assert.equal(
          childAfter.turnItems.find(
            (item) => item.type === "subagent" && item.subagentId === subagentId,
          )?.status,
          nativeStatus,
        );
        if (remote) {
          const descendant = childAfter.subagents.find((entry) => entry.remoteChild !== undefined);
          assert.equal(descendant?.status, "interrupted");
          assert.notEqual(descendant?.remoteChild?.stoppedThere, true);
        }
        // Stop reached the provider turn that owns the shell.
        if (background === "command") assert.deepEqual(interrupted, [["bg-sleep"]]);
        assert.equal(childAfter.runs.length, 1);
        // A Stop accepted before the run's checkpoint settled it ends that run as interrupted.
        assert.equal(
          childAfter.runs.find((run) => run.id === child.turn.runId)?.status,
          cancelAt === "checkpoint" ? "interrupted" : "completed",
        );
        assert.deepEqual(
          childAfter.runtimeRequests.map((request) => [request.id, request.status]),
          [
            ["request:owned", "resolved"],
            ["request:unrelated", "pending"],
          ],
        );

        const after = yield* service.taskStatus(scope, task.id);
        assert.equal(after.status, "interrupted");
        assert.equal(after.workState, "result_available");
        const settledTask = yield* parentTask;
        assert.equal(settledTask?.status, "interrupted");
        assert.notEqual(settledTask?.completedAt, null);
        assert.equal(settledTask?.cancelledRunId, child.turn.runId);

        return { scope, taskId: task.id, settled: settledTask };
      }).pipe(Effect.provide(makeLayerTest(false)));
      if (stopped === undefined) return;

      // A server restarted on the same database runs startup recovery and keeps the outcome.
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        yield* orchestrator.recoverDelegatedTasks;
        const task = (yield* orchestrator.getThreadProjection(
          stopped.scope.thread!.threadId,
        )).subagents.find((entry) => entry.id === stopped.taskId);
        const status = yield* service.taskStatus(stopped.scope, stopped.taskId);
        assert.equal(status.status, "interrupted");
        assert.equal(status.summary, task?.result);
        assert.equal(task?.status, "interrupted");
        assert.notEqual(task?.completedAt, null);
        if (stopped.settled !== undefined) assert.deepEqual(task, stopped.settled);
      }).pipe(Effect.provide(makeLayerTest(true)));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

it.effect("task_cancel ends a delegated child's background native subagent", () =>
  cancelBackgroundOnlyTask("subagent"),
);

it.effect("task_cancel ends a delegated child's background shell command", () =>
  cancelBackgroundOnlyTask("command"),
);

it.effect("task_cancel ends background work while the child's run captures its checkpoint", () =>
  cancelBackgroundOnlyTask("command", { cancelAt: "checkpoint" }),
);

it.effect("cancellation and Stop commit together and recover before the outbox ran", () =>
  cancelBackgroundOnlyTask("subagent", { cancelAt: "recorded" }),
);

it.effect("task_cancel stops a remote descendant without reacquiring its parent lock", () =>
  cancelBackgroundOnlyTask("command", { remote: true }),
);

it.effect("a native background subagent delegates after its parent's run completes", () =>
  cancelBackgroundOnlyTask("subagent", { cancelAt: "delegate" }),
);

function killTestProcessGroup(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
}

it.live(
  "task_cancel stops handed-off server background jobs on child and descendants without waking them, while top-level Stop preserves its own",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cancel-bg-jobs-" });
        const cwd = directory;
        const stateDir = path.join(directory, "bg-state");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const reapedUnits: Array<string> = [];
        let unitCounter = 0;
        const scope: AgentScopeShape = {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args }) =>
            Effect.sync(() => ({
              command,
              args,
              unit: `t3code-job-${++unitCounter}.scope`,
            })),
          reapScope: (unit) =>
            Effect.sync(() => {
              reapedUnits.push(unit);
              return { reaped: true, hadLiveProcesses: true };
            }),
        };
        const jobsLayer = BackgroundJobService.layerWithPendingWork.pipe(
          Layer.provide(ServerConfig.layerTest(stateDir, stateDir)),
          Layer.provide(Layer.succeed(AgentScope, scope)),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const baseLayer = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-cancel-bg-jobs-",
          name: "task-cancel-bg-jobs",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          providerRegistry: ProviderRegistryMock.layer([provider]),
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-bg"),
            "Task Cancel BG",
          ),
        }).pipe(Layer.provideMerge(jobsLayer));
        const appLayer = Layer.mergeAll(
          OrchestratorMcpService.layer,
          BackgroundJobReactor.layer,
        ).pipe(Layer.provideMerge(baseLayer));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const jobs = yield* BackgroundJobService.BackgroundJobService;
          const pendingWork = yield* BackgroundJobPendingWork;
          const reactor = yield* BackgroundJobReactor.BackgroundJobReactor;
          const eventSink = yield* EventSink.EventSinkV2;

          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink.latestSequence().pipe(
              Effect.flatMap((afterSequence) =>
                eventSink.stream({ afterSequence }).pipe(
                  Stream.map((stored) => stored.event),
                  Stream.filter(predicate),
                  Stream.take(1),
                  Stream.runDrain,
                  Effect.forkScoped,
                ),
              ),
            );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );

          const parentThreadId = ThreadId.make("thread:cancel-bg-parent");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:cancel-bg"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const parentRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Start work",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);

          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate-child"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Child task",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);

          const childTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = childTask.childThreadId!;
          const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;

          const grandchildRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate-grandchild"),
            parentThreadId: childThreadId,
            parentRunId: childRun.id,
            parentNodeId: childRun.rootNodeId!,
            task: "Grandchild task",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(grandchildRunning);

          const grandchildTask = (yield* orchestrator.getThreadProjection(childThreadId))
            .subagents[0]!;
          const grandchildThreadId = grandchildTask.childThreadId!;
          const grandchildRun = (yield* orchestrator.getThreadProjection(grandchildThreadId))
            .runs[0]!;

          const makeCaller = (runId: typeof parentRun.id, subagent: boolean) => ({
            environmentId: EnvironmentId.make("environment:task-cancel-bg"),
            sessionId: "session-bg",
            runId,
            providerInstanceId: instanceId,
            provider: driver,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            subagent,
          });

          // Parent, child, and grandchild each hand off a background job.
          const jobsDir = path.join(stateDir, "userdata", "jobs");
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              const entries = yield* fs
                .readDirectory(jobsDir)
                .pipe(Effect.orElseSucceed(() => [] as Array<string>));
              for (const id of entries) {
                const raw = yield* fs
                  .readFileString(path.join(jobsDir, id, "job.json"))
                  .pipe(Effect.orElseSucceed(() => ""));
                const match = /"pid":(\d+)/.exec(raw);
                if (match) killTestProcessGroup(Number.parseInt(match[1]!, 10));
              }
            }),
          );
          yield* jobs.bash({
            threadId: parentThreadId,
            cwd,
            command: "sleep 30",
            wait: 0,
            caller: makeCaller(parentRun.id, false),
          });
          yield* jobs.bash({
            threadId: childThreadId,
            cwd,
            command: "sleep 30",
            wait: 0,
            caller: makeCaller(childRun.id, true),
          });
          yield* jobs.bash({
            threadId: grandchildThreadId,
            cwd,
            command: "sleep 30",
            wait: 0,
            caller: makeCaller(grandchildRun.id, true),
          });

          // Finish child and grandchild turns so both sit waiting on their handed-off jobs.
          const finishTurn = (threadId: ThreadId) =>
            Effect.gen(function* () {
              const started = turns.find((entry) => entry.turn.threadId === threadId)!;
              const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
              const now = yield* DateTime.now;
              const done = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === started.turn.runId &&
                  event.payload.status === "completed",
              );
              for (const event of [
                {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: { ...turn, status: "completed", completedAt: now },
                },
                {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: turn.providerThreadId,
                  providerTurnId: turn.id,
                  runOrdinal: started.turn.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                },
              ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) {
                yield* Queue.offer(started.events, event);
              }
              yield* Fiber.join(done);
            });
          yield* finishTurn(grandchildThreadId);
          yield* finishTurn(childThreadId);
          yield* worker.drain();

          const parentScope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-bg"),
            requestNamespace: "provider-session:cancel-bg",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:cancel-bg",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };

          const cancelled = yield* service.cancelTask(parentScope, {
            taskId: childTask.id,
            clientRequestId: "cancel-child-bg",
          });
          assert.equal(cancelled.status, "cancel_requested");
          yield* worker.drain();

          // Child and grandchild background jobs must be stopped and removed from pending work.
          const [childJob] = yield* jobs.list(childThreadId);
          const [grandchildJob] = yield* jobs.list(grandchildThreadId);
          assert.equal(childJob?.status, "stopped");
          assert.equal(childJob?.delivered, true);
          assert.equal(grandchildJob?.status, "stopped");
          assert.equal(grandchildJob?.delivered, true);
          assert.deepEqual(pendingWork.forThread(childThreadId), []);
          assert.deepEqual(pendingWork.forThread(grandchildThreadId), []);
          assert.isAtLeast(reapedUnits.length, 2);

          // Reactor sweep must not wake cancelled child or grandchild.
          yield* reactor.sweep;
          assert.equal((yield* orchestrator.getThreadProjection(childThreadId)).runs.length, 1);
          assert.equal(
            (yield* orchestrator.getThreadProjection(grandchildThreadId)).runs.length,
            1,
          );

          // Even a late racing wake dispatched under the lock must not start a new run on child.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("background-job:wake:late-stale-job"),
            threadId: childThreadId,
            messageId: MessageId.make("background-job:late-stale-job"),
            text: "Background job late completed (exit 0)",
            notification: {
              sourceRunId: childRun.id,
              source: { kind: "command", commandCount: 1 },
              outcome: "completed",
              summary: 'Command "sleep 30" finished (exit 0)',
              detail: "sleep 30",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
          assert.equal((yield* orchestrator.getThreadProjection(childThreadId)).runs.length, 1);

          // Resuming the child and redirecting it via restart_active or plain run.interrupt
          // (holdQueue: false) must preserve its running background jobs and still deliver their wakes.
          const resumeRunning = yield* turnRunning();
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("resume-child-after-cancel"),
            threadId: childThreadId,
            messageId: MessageId.make("message:resume-child"),
            text: "Resume child",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(resumeRunning);
          const resumedRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)!;

          // Redirect the running turn with restart_active (sets queueContinues: true on resumedRun).
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("restart-child-turn"),
            threadId: childThreadId,
            messageId: MessageId.make("message:restart-child"),
            text: "Also do Y",
            attachments: [],
            dispatchMode: { type: "restart_active", targetRunId: resumedRun.id },
            createdBy: "user",
            creationSource: "web",
          });
          const restartedRunning = yield* turnRunning();
          const resumedTurnEntry = turns.findLast(
            (entry) => entry.turn.threadId === childThreadId,
          )!;
          const resumedProviderTurn = (yield* orchestrator.getThreadProjection(
            childThreadId,
          )).providerTurns.find((turn) => turn.runAttemptId === resumedRun.activeAttemptId)!;
          const interruptedNow = yield* DateTime.now;
          for (const event of [
            {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                ...resumedProviderTurn,
                status: "interrupted",
                completedAt: interruptedNow,
              },
            },
            {
              type: "turn.terminal",
              driver,
              providerThreadId: resumedProviderTurn.providerThreadId,
              providerTurnId: resumedProviderTurn.id,
              runOrdinal: resumedTurnEntry.turn.runOrdinal,
              status: "interrupted",
              failure: null,
              threadDisposition: "reusable",
            },
          ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) {
            yield* Queue.offer(resumedTurnEntry.events, event);
          }
          yield* worker.drain();
          yield* Fiber.join(restartedRunning);

          const runsBeforeRestartWake = (yield* orchestrator.getThreadProjection(childThreadId))
            .runs.length;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("background-job:wake:from-restarted-run"),
            threadId: childThreadId,
            messageId: MessageId.make("background-job:from-restarted-run"),
            text: "Background job build completed (exit 0)",
            notification: {
              sourceRunId: resumedRun.id,
              source: { kind: "command", commandCount: 1 },
              outcome: "completed",
              summary: 'Command "build" finished (exit 0)',
              detail: "build",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
          assert.equal(
            (yield* orchestrator.getThreadProjection(childThreadId)).runs.length,
            runsBeforeRestartWake + 1,
          );

          // Plain run.interrupt (holdQueue: false) on the child must also preserve its job and wake it.
          const restartedRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
            (run) => run.status === "running",
          )!;
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("plain-interrupt-child"),
            threadId: childThreadId,
            runId: restartedRun.id,
            holdQueue: false,
          });
          const runsBeforePlainInterruptWake = (yield* orchestrator.getThreadProjection(
            childThreadId,
          )).runs.length;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("background-job:wake:after-plain-interrupt"),
            threadId: childThreadId,
            messageId: MessageId.make("background-job:after-plain-interrupt"),
            text: "Background job test completed (exit 0)",
            notification: {
              sourceRunId: restartedRun.id,
              source: { kind: "command", commandCount: 1 },
              outcome: "completed",
              summary: 'Command "test" finished (exit 0)',
              detail: "test",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
          assert.equal(
            (yield* orchestrator.getThreadProjection(childThreadId)).runs.length,
            runsBeforePlainInterruptWake + 1,
          );

          // Stopping the top-level parent thread must still preserve its own handed-off job.
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop-top-level-parent"),
            threadId: parentThreadId,
            stopDelegatedTasks: false,
          });
          const [parentJob] = yield* jobs.list(parentThreadId);
          assert.equal(parentJob?.status, "running");
          assert.equal(parentJob?.delivered, false);
          assert.lengthOf(pendingWork.forThread(parentThreadId), 1);
          assert.deepEqual(reapedUnits.toSorted(), ["t3code-job-2.scope", "t3code-job-3.scope"]);
        }).pipe(Effect.provide(appLayer));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
