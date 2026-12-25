import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, NodeId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { layerEmpty as emptyProviderRegistry } from "../../provider/ProviderRegistry.ts";
import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import {
  BackgroundJobService,
  layer as backgroundJobServiceLayer,
} from "./BackgroundJobService.ts";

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
  readonly subagents?: ReadonlyMap<
    ThreadId,
    ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "origin">>
  >;
  readonly workspaceRoot: string;
  readonly hook?: string;
  readonly timeoutMs?: string;
}) => {
  const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getThreadShell: (threadId: ThreadId) => Effect.succeed(input.shells.get(threadId) ?? null),
    getThreadRecords: (
      threadId: ThreadId,
      _fields: ReadonlyArray<string>,
      filter?: { readonly subagentIds?: ReadonlyArray<NodeId> },
    ) => {
      const records = input.subagents?.get(threadId) ?? [];
      const wanted = filter?.subagentIds ? new Set<string>(filter.subagentIds) : undefined;
      return Effect.succeed({
        subagents: wanted ? records.filter((record) => wanted.has(record.id)) : records,
      });
    },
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
    emptyProviderRegistry,
    backgroundJobServiceLayer.pipe(
      Layer.provide(
        Layer.succeed(HostProcess.Environment, {
          ...process.env,
          T3CODE_COMMAND_CHECK_HOOK: input.hook,
          T3CODE_COMMAND_CHECK_HOOK_TIMEOUT_MS: input.timeoutMs,
        }),
      ),
      Layer.provide(ServerConfig.layerTest(input.baseDir, input.baseDir)),
      Layer.provide(Layer.succeed(AgentScope, AgentScope.defaultValue())),
    ),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  return McpHttpServer.layerBackgroundJobToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(deps),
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
        [
          threadWithWt,
          makeThreadShell(threadWithWt, {
            worktreePath: worktreeDir,
            activeRunId: null,
            latestRunId: RunId.make("other"),
            pendingBackgroundTasks: [
              {
                taskId: "native",
                kind: "subagent",
                providerInstanceId: ProviderInstanceId.make("pi"),
                runId: RunId.make("finished"),
              },
            ],
          }),
        ],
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
        const jobs = yield* (yield* BackgroundJobService).inspectPending();
        expect(jobs.find((job) => job.record.id === wtResult.id)?.record.runId).toBe("finished");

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

it.live("checks the resolved job and caller before launch and requires an explicit allow", () =>
  withTempDir((dir) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hook = path.join(dir, "policy hook");
      const workspaceRoot = path.join(dir, "link");
      yield* fs.symlink(dir, workspaceRoot);
      const threadId = ThreadId.make("thread-verified");
      const scope = makeThreadScope(threadId);
      const shells = new Map([
        [threadId, makeThreadShell(threadId, { activeRunId: RunId.make("run-1") })],
      ]);
      const command = "sleep 30";
      const start = callTool(scope, "t3_background_job_start", { command });
      const writeHook = (body: string) =>
        fs.writeFileString(hook, `#!/bin/sh\ncat > request.json\n${body}\n`, { mode: 0o700 });
      yield* Effect.gen(function* () {
        for (const [body, reason] of [
          [null, "Could not start"],
          [`echo '{"decision":"deny","reason":"test refusal"}'`, "test refusal"],
          [`echo '{"decision":"allow"}'; exit 1`, "status 1"],
          ["echo invalid", "invalid response"],
          [`echo '{"decision":"allow","error":true}'`, "invalid response"],
          ["exec sleep 30", "timed out"],
        ] as const) {
          if (body !== null) yield* writeHook(body);
          const result = yield* start;
          expect(result.isError).toBe(true);
          expect(result.raw).toContain(reason);
          expect(yield* fs.exists(path.join(dir, "jobs"))).toBe(false);
        }
        const cwd = yield* fs.realPath(dir);
        expect(
          yield* decodeUnknownJson(yield* fs.readFileString(path.join(dir, "request.json"))),
        ).toEqual({
          v: 1,
          tool: "t3_background_job_start",
          command,
          cwd,
          environmentId: "env-1",
          threadId,
          sessionId: "session-1",
          runId: "run-1",
          providerInstanceId: "pi",
          provider: null,
          runtimeMode: "full-access",
          interactionMode: "default",
          subagent: false,
        });
        const unified = {
          ...scope,
          capabilities: new Set([...scope.capabilities, "bash" as const]),
        };
        expect(Result.isFailure(yield* Effect.result(callTool(scope, "bash", { command })))).toBe(
          true,
        );
        expect(
          Result.isFailure(
            yield* Effect.result(callTool(unified, "t3_background_job_start", { command })),
          ),
        ).toBe(true);
        yield* writeHook(`echo '{"decision":"deny","reason":"unified refusal"}'`);
        const denied = yield* callTool(unified, "bash", { command, wait: 0 });
        expect(denied.raw).toContain("unified refusal");
        expect(
          yield* decodeUnknownJson(yield* fs.readFileString(path.join(dir, "request.json"))),
        ).toMatchObject({
          tool: "bash",
          command,
          cwd,
          threadId,
          runId: "run-1",
        });
        expect(yield* fs.exists(path.join(dir, "jobs"))).toBe(false);
        yield* writeHook(`echo '{"decision":"allow"}'`);
        const allowed = yield* start;
        expect(allowed.isError).toBe(false);
        const { id } = allowed.value as { id: string };
        yield* callTool(scope, "t3_background_job_stop", { id });
        expect(allowed.value).toMatchObject({ cwd });
      }).pipe(
        Effect.provide(
          makeToolsTestLayer({ baseDir: dir, shells, workspaceRoot, hook, timeoutMs: "500" }),
        ),
      );
    }),
  ),
);

it.effect(
  "refuses t3_background_job_start when pending native subagents from multiple runs share a provider, while ignoring app-owned delegated tasks and allowing same-run or other-provider subagents",
  () =>
    withTempDir((dir) =>
      Effect.gen(function* () {
        const ambiguousThread = ThreadId.make("thread-ambiguous");
        const untaggedPairThread = ThreadId.make("thread-untagged-pair");
        const sameRunThread = ThreadId.make("thread-same-run");
        const otherProviderThread = ThreadId.make("thread-other-provider");
        const delegatedAndNativeThread = ThreadId.make("thread-delegated-and-native");
        const delegatedOnlyThread = ThreadId.make("thread-delegated-only");
        const delegatedTaskId = NodeId.make("node:delegated-task:1");
        const nativeSubagentId = NodeId.make("node:native-subagent:2");
        const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            ambiguousThread,
            makeThreadShell(ambiguousThread, {
              activeRunId: null,
              latestRunId: RunId.make("run-2"),
              pendingBackgroundTasks: [
                {
                  taskId: "sub-1",
                  kind: "subagent",
                  providerInstanceId: ProviderInstanceId.make("pi"),
                  runId: RunId.make("run-1"),
                },
                {
                  taskId: "sub-2",
                  kind: "subagent",
                  providerInstanceId: ProviderInstanceId.make("pi"),
                  runId: RunId.make("run-2"),
                },
              ],
            }),
          ],
          [
            untaggedPairThread,
            makeThreadShell(untaggedPairThread, {
              activeRunId: null,
              latestRunId: RunId.make("run-2"),
              pendingBackgroundTasks: [
                {
                  taskId: "sub-1",
                  kind: "subagent",
                  providerInstanceId: ProviderInstanceId.make("pi"),
                },
                {
                  taskId: "sub-2",
                  kind: "subagent",
                  providerInstanceId: ProviderInstanceId.make("pi"),
                },
              ],
            }),
          ],
          [
            sameRunThread,
            makeThreadShell(sameRunThread, {
              activeRunId: null,
              latestRunId: RunId.make("run-2"),
              pendingBackgroundTasks: [
                {
                  taskId: "sub-1",
                  kind: "subagent",
                  providerInstanceId: ProviderInstanceId.make("pi"),
                  runId: RunId.make("run-1"),
                },
                {
                  taskId: "sub-2",
                  kind: "subagent",
                  providerInstanceId: ProviderInstanceId.make("pi"),
                  runId: RunId.make("run-1"),
                },
              ],
            }),
          ],
          [
            otherProviderThread,
            makeThreadShell(otherProviderThread, {
              activeRunId: null,
              latestRunId: RunId.make("run-2"),
              pendingBackgroundTasks: [
                {
                  taskId: "sub-1",
                  kind: "subagent",
                  providerInstanceId: ProviderInstanceId.make("pi"),
                  runId: RunId.make("run-1"),
                },
                {
                  taskId: "sub-2",
                  kind: "subagent",
                  providerInstanceId: ProviderInstanceId.make("other-pi"),
                  runId: RunId.make("run-2"),
                },
              ],
            }),
          ],
          [
            delegatedAndNativeThread,
            makeThreadShell(delegatedAndNativeThread, {
              activeRunId: null,
              latestRunId: RunId.make("run-3"),
              pendingBackgroundTasks: [
                {
                  taskId: delegatedTaskId,
                  kind: "subagent",
                  providerInstanceId: ProviderInstanceId.make("pi"),
                  runId: RunId.make("run-1"),
                },
                {
                  taskId: nativeSubagentId,
                  kind: "subagent",
                  providerInstanceId: ProviderInstanceId.make("pi"),
                  runId: RunId.make("run-2"),
                },
              ],
            }),
          ],
          [
            delegatedOnlyThread,
            makeThreadShell(delegatedOnlyThread, {
              activeRunId: null,
              latestRunId: RunId.make("run-2"),
              pendingBackgroundTasks: [
                {
                  taskId: delegatedTaskId,
                  kind: "subagent",
                  providerInstanceId: ProviderInstanceId.make("pi"),
                  runId: RunId.make("run-1"),
                },
              ],
            }),
          ],
        ]);
        const subagents = new Map<
          ThreadId,
          ReadonlyArray<Pick<OrchestrationV2Subagent, "id" | "origin">>
        >([
          [
            delegatedAndNativeThread,
            [
              { id: delegatedTaskId, origin: "app_owned" },
              { id: nativeSubagentId, origin: "provider_native" },
            ],
          ],
          [delegatedOnlyThread, [{ id: delegatedTaskId, origin: "app_owned" }]],
        ]);

        yield* Effect.gen(function* () {
          const jobs = yield* BackgroundJobService;

          const ambiguous = yield* callTool(
            makeThreadScope(ambiguousThread),
            "t3_background_job_start",
            { command: "sleep 30" },
          );
          expect(ambiguous.isError).toBe(true);
          expect(ambiguous.value).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            code: "invalid_request",
          });

          const untaggedPair = yield* callTool(
            makeThreadScope(untaggedPairThread),
            "t3_background_job_start",
            { command: "sleep 30" },
          );
          expect(untaggedPair.isError).toBe(true);
          expect(untaggedPair.value).toMatchObject({
            _tag: "OrchestratorMcpFailure",
            code: "invalid_request",
          });
          expect(yield* jobs.inspectPending()).toHaveLength(0);

          const sameRun = yield* callTool(
            makeThreadScope(sameRunThread),
            "t3_background_job_start",
            { command: "sleep 30" },
          );
          expect(sameRun.isError).toBe(false);
          const sameRunId = (sameRun.value as { id: string }).id;

          const otherProvider = yield* callTool(
            makeThreadScope(otherProviderThread),
            "t3_background_job_start",
            { command: "sleep 30" },
          );
          expect(otherProvider.isError).toBe(false);
          const otherProviderId = (otherProvider.value as { id: string }).id;

          const delegatedAndNative = yield* callTool(
            makeThreadScope(delegatedAndNativeThread),
            "t3_background_job_start",
            { command: "sleep 30" },
          );
          expect(delegatedAndNative.isError).toBe(false);
          const delegatedAndNativeId = (delegatedAndNative.value as { id: string }).id;

          const delegatedOnly = yield* callTool(
            makeThreadScope(delegatedOnlyThread),
            "t3_background_job_start",
            { command: "sleep 30" },
          );
          expect(delegatedOnly.isError).toBe(false);
          const delegatedOnlyId = (delegatedOnly.value as { id: string }).id;

          const pending = yield* jobs.inspectPending();
          expect(pending.find((job) => job.record.id === sameRunId)?.record.runId).toBe("run-1");
          expect(pending.find((job) => job.record.id === otherProviderId)?.record.runId).toBe(
            "run-1",
          );
          expect(pending.find((job) => job.record.id === delegatedAndNativeId)?.record.runId).toBe(
            "run-2",
          );
          expect(pending.find((job) => job.record.id === delegatedOnlyId)?.record.runId).toBe(
            "run-2",
          );

          yield* callTool(makeThreadScope(sameRunThread), "t3_background_job_stop", {
            id: sameRunId,
          });
          yield* callTool(makeThreadScope(otherProviderThread), "t3_background_job_stop", {
            id: otherProviderId,
          });
          yield* callTool(makeThreadScope(delegatedAndNativeThread), "t3_background_job_stop", {
            id: delegatedAndNativeId,
          });
          yield* callTool(makeThreadScope(delegatedOnlyThread), "t3_background_job_stop", {
            id: delegatedOnlyId,
          });
        }).pipe(
          Effect.provide(
            makeToolsTestLayer({
              baseDir: dir,
              shells,
              subagents,
              workspaceRoot: dir,
            }),
          ),
        );
      }),
    ),
);
