import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  type AuthEnvironmentScope,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentId,
  EventId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  OrchestrationV2AppThread,
  OrchestrationV2Subagent,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import * as OrchestrationHttp from "../../orchestration-v2/http.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ProjectEnrichmentService } from "../../project/ProjectEnrichmentService.ts";
import * as ServerSettings from "../../serverSettings.ts";

class ShellTrimmingTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.orchestration,
) {}

const now = DateTime.makeUnsafe("2026-09-29T00:00:00.000Z");
const environmentId = EnvironmentId.make("source-env");

const thread = Schema.decodeSync(OrchestrationV2AppThread)({
  id: "source-thread",
  projectId: "source-project",
  title: "Source conversation",
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: "source-thread", parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const remoteTask = Schema.decodeSync(OrchestrationV2Subagent)({
  id: "node:remote-task",
  threadId: "task-parent",
  runId: null,
  parentNodeId: "node:task-parent-root",
  origin: "app_owned",
  createdBy: "agent",
  driver: "remote",
  providerInstanceId: "codex",
  providerThreadId: null,
  childThreadId: null,
  remoteChild: { environmentId: "environment:box", threadId: "thread:on-the-box", label: "Box" },
  nativeTaskRef: null,
  prompt: "Run the suite there.",
  title: null,
  model: null,
  status: "completed",
  result: "Done",
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

const serveOrchestrationHttp = Effect.gen(function* () {
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "shell-trimming-http" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { runEffectWorker: false },
  );
  const services = yield* Layer.build(
    Layer.mergeAll(
      runtime,
      ThreadManagementService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(runtime, CommandReceiptStore.layer, ServerSettings.layerTest({})),
        ),
      ),
      OrchestrationEventStore.layer,
      ProjectStore.layer,
    ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  );
  const eventSink = Context.get(services, EventSinkV2);
  yield* eventSink.write({
    events: [
      {
        id: EventId.make("create-source"),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: now,
        payload: thread,
      },
    ],
  });
  const routes = HttpApiBuilder.layer(ShellTrimmingTestApi).pipe(
    Layer.provide(OrchestrationHttp.layer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provide(
      Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
        Effect.suspend(() =>
          effect.pipe(
            Effect.provideService(EnvironmentAuthenticatedPrincipal, {
              sessionId: AuthSessionId.make("test-session"),
              subject: "test",
              method: "bearer-access-token",
              scopes: new Set<AuthEnvironmentScope>(["orchestration:read"]),
            }),
          ),
        ),
      ),
    ),
    Layer.provide(Layer.succeedContext(services)),
    Layer.provide(Layer.mock(ProjectEnrichmentService)({})),
    Layer.provide(HttpPlatform.layer),
    Layer.provide(Etag.layerWeak),
    Layer.provide(NodeServices.layer),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  return { eventSink, handler };
});

it.effect("omits idle subagent parents from HTTP shell only when omitIdleSubagentParents=1", () =>
  Effect.gen(function* () {
    const { eventSink, handler } = yield* serveOrchestrationHttp;
    const subagent = (id: string, parent: string) => {
      const threadId = ThreadId.make(id);
      return {
        id: EventId.make(`create-${id}`),
        type: "thread.created" as const,
        threadId,
        occurredAt: now,
        payload: {
          ...thread,
          id: threadId,
          lineage: {
            rootThreadId: thread.id,
            parentThreadId: ThreadId.make(parent),
            relationshipToParent: "subagent" as const,
          },
        },
      };
    };
    yield* eventSink.write({
      events: [
        subagent("above-task-parent", thread.id),
        subagent("task-parent", "above-task-parent"),
        subagent("idle-parent", thread.id),
        subagent("idle-leaf", "idle-parent"),
        {
          id: EventId.make("create-remote-task"),
          type: "subagent.updated",
          threadId: remoteTask.threadId,
          occurredAt: now,
          payload: remoteTask,
        },
      ],
    });
    const subagentIds = (query: string) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://localhost/api/orchestration/shell${query}`, {
            headers: { [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT },
          }),
        );
        const snapshot = (await response.json()) as {
          readonly threads: ReadonlyArray<{ readonly id: string }>;
        };
        return snapshot.threads.map((row) => row.id).toSorted();
      });

    expect(yield* subagentIds("?omitIdleSubagents=1")).toEqual([
      "above-task-parent",
      "idle-parent",
      thread.id,
      "task-parent",
    ]);
    expect(yield* subagentIds("?omitIdleSubagents=1&omitIdleSubagentParents=1")).toEqual([
      "above-task-parent",
      thread.id,
      "task-parent",
    ]);
  }),
);
