import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import { layer as backgroundJobServiceLayer } from "./BackgroundJobService.ts";

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

function makeThreadShell(
  threadId: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const now = DateTime.makeUnsafe("2026-12-12T20:00:00.000Z");
  return {
    id: threadId,
    projectId: ProjectId.make("project-1"),
    title: "Test thread",
    providerInstanceId: ProviderInstanceId.make("pi"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("pi"),
      model: "claude-opus-5-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    createdBy: "user",
    creationSource: "ui",
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    tags: [],
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    autoSettleDisabledAt: null,
    pinnedAt: null,
    snoozedUntil: null,
    ...overrides,
  } as OrchestrationV2ThreadShell;
}

function makeThreadScope(threadId: ThreadId): McpInvocationContext.McpInvocationScope {
  return {
    environmentId: EnvironmentId.make("env-1"),
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
    requestNamespace: `thread:${threadId}`,
    thread: {
      threadId,
      providerSessionId: "session-1",
      providerInstanceId: ProviderInstanceId.make("pi"),
    },
    client: undefined,
  };
}

function makeOutsideClientScope(): McpInvocationContext.McpInvocationScope {
  return {
    environmentId: EnvironmentId.make("env-1"),
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
    requestNamespace: "client:outside",
    thread: undefined,
    client: {
      sessionId: "client-1",
      label: "External CLI",
      access: "full-access",
    },
  };
}

const makeToolsTestLayer = (input: {
  readonly baseDir: string;
  readonly shells: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly workspaceRoot: string;
}) => {
  const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getThreadShell: (threadId: ThreadId) => Effect.succeed(input.shells.get(threadId) ?? null),
  } as unknown as ThreadManagementService.ThreadManagementService["Service"]);

  const projectsLayer = Layer.succeed(ProjectService.ProjectService, {
    getById: (projectId: ProjectId) =>
      Effect.succeed(
        projectId === ProjectId.make("project-1")
          ? Option.some({
              id: projectId,
              workspaceRoot: input.workspaceRoot,
            })
          : Option.none(),
      ),
  } as unknown as ProjectService.ProjectService["Service"]);

  const analyticsLayer = Layer.succeed(AnalyticsService.AnalyticsService, {
    record: () => Effect.void,
  } as unknown as AnalyticsService.AnalyticsService["Service"]);

  const deps = Layer.mergeAll(
    threadsLayer,
    projectsLayer,
    analyticsLayer,
    backgroundJobServiceLayer.pipe(
      Layer.provide(ServerConfig.layerTest(input.baseDir, input.baseDir)),
      Layer.provide(Layer.succeed(AgentScope, AgentScope.defaultValue())),
    ),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  return McpHttpServer.layerBackgroundJobToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(deps),
  );
};

const testMcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const callTool = Effect.fn("BackgroundJobTools.test.callTool")(function* (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) {
  const mcp = yield* McpServer.McpServer;
  const response = yield* mcp
    .callTool({ name, arguments: args })
    .pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, testMcpClient),
    );
  const textContent = response.content[0];
  const raw = textContent && textContent.type === "text" ? textContent.text : "";
  const parsed =
    response.structuredContent ??
    (yield* decodeUnknownJson(raw).pipe(Effect.orElseSucceed(() => raw)));
  return { isError: response.isError === true, value: parsed, raw };
});

const withTempDir = <A, E, R>(fn: (dir: string) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bg-tools-test-" });
      return yield* fn(dir);
    }),
  ).pipe(Effect.provide(NodeServices.layer));

it.effect("starts, lists, and stops a job with default worktree/project cwd fallback", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktreeDir = path.join(dir, "wt");
      const projectDir = path.join(dir, "proj");
      yield* fs.makeDirectory(worktreeDir, { recursive: true });
      yield* fs.makeDirectory(projectDir, { recursive: true });

      const threadWithWt = ThreadId.make("thread-wt");
      const threadWithProj = ThreadId.make("thread-proj");
      const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
        [threadWithWt, makeThreadShell(threadWithWt, { worktreePath: worktreeDir })],
        [threadWithProj, makeThreadShell(threadWithProj, { worktreePath: null })],
      ]);

      yield* Effect.gen(function* () {
        const startedWt = yield* callTool(
          makeThreadScope(threadWithWt),
          "t3_background_job_start",
          { command: "sleep 30", name: "wt-job" },
        );
        expect(startedWt.isError).toBe(false);
        const wtResult = startedWt.value as { id: string; cwd: string; logPath: string };
        expect(wtResult.cwd).toBe(worktreeDir);
        expect(wtResult.logPath).toContain(wtResult.id);

        const startedProj = yield* callTool(
          makeThreadScope(threadWithProj),
          "t3_background_job_start",
          { command: "sleep 30" },
        );
        expect(startedProj.isError).toBe(false);
        const projResult = startedProj.value as { id: string; cwd: string };
        expect(projResult.cwd).toBe(projectDir);

        const listed = yield* callTool(makeThreadScope(threadWithWt), "t3_background_job_list", {});
        expect(listed.isError).toBe(false);
        const listResult = listed.value as { jobs: ReadonlyArray<{ id: string; status: string }> };
        expect(listResult.jobs).toHaveLength(1);
        expect(listResult.jobs[0]!.id).toBe(wtResult.id);
        expect(listResult.jobs[0]!.status).toBe("running");

        const stoppedWt = yield* callTool(makeThreadScope(threadWithWt), "t3_background_job_stop", {
          id: wtResult.id,
        });
        expect(stoppedWt.isError).toBe(false);
        expect((stoppedWt.value as { status: string }).status).toBe("stopped");

        const stoppedProj = yield* callTool(
          makeThreadScope(threadWithProj),
          "t3_background_job_stop",
          { id: projResult.id },
        );
        expect(stoppedProj.isError).toBe(false);
      }).pipe(
        Effect.provide(
          makeToolsTestLayer({
            baseDir: dir,
            shells,
            workspaceRoot: projectDir,
          }),
        ),
      );
    }),
  ),
);

it.effect(
  "refuses outside clients and below-full-access linked threads, while allowing full-access links",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const fencedThread = ThreadId.make("thread-fenced");
        const fullLinkThread = ThreadId.make("thread-full-link");
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            fencedThread,
            makeThreadShell(fencedThread, {
              linkOrigin: {
                sessionId: "link-1",
                label: "Peer machine",
                access: "auto",
              },
            }),
          ],
          [
            fullLinkThread,
            makeThreadShell(fullLinkThread, {
              linkOrigin: {
                sessionId: "link-2",
                label: "Trusted peer",
                access: "full-access",
              },
            }),
          ],
        ]);

        yield* Effect.gen(function* () {
          const outside = yield* Effect.result(
            callTool(makeOutsideClientScope(), "t3_background_job_start", {
              command: "echo hi",
              cwd: dir,
            }),
          );
          expect(Result.isFailure(outside)).toBe(true);
          if (Result.isFailure(outside)) {
            expect(outside.failure.message).toContain("not found");
          }

          const fenced = yield* callTool(makeThreadScope(fencedThread), "t3_background_job_start", {
            command: "echo hi",
            cwd: dir,
          });
          expect(fenced.isError).toBe(true);
          expect(fenced.raw).toContain("linked environment");

          const allowed = yield* callTool(
            makeThreadScope(fullLinkThread),
            "t3_background_job_start",
            { command: "sleep 30", cwd: dir },
          );
          expect(allowed.isError).toBe(false);
          const id = (allowed.value as { id: string }).id;
          yield* callTool(makeThreadScope(fullLinkThread), "t3_background_job_stop", { id });
        }).pipe(
          Effect.provide(
            makeToolsTestLayer({
              baseDir: dir,
              shells,
              workspaceRoot: dir,
            }),
          ),
        );
      }),
    ),
);
