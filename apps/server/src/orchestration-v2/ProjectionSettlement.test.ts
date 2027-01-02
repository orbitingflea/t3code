import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
} from "../../testkit/PullRequestFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const layerSql = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const old = DateTime.subtract(now, { days: 10 });
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test-model" };

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:settlement:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:settlement"),
    title: name,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feature",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: old,
    updatedAt: old,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
  yield* store.apply({
    id: EventId.make(`event:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: old,
    payload: thread,
  });
  return threadId;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"] = "completed",
  ordinal = 1,
  overrides: Partial<OrchestrationV2Run> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  yield* store.apply({
    id: EventId.make(`event:${runId}`),
    type: "run.created",
    threadId,
    occurredAt: old,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: old,
      startedAt: status === "queued" ? null : old,
      completedAt: ["completed", "rolled_back", "failed"].includes(status) ? old : null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    },
  });
  return runId;
});

const createItem = Effect.fn(function* (
  threadId: ThreadId,
  runId: RunId,
  status: "idle" | "running" | "completed",
  persistent = false,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply({
    id: EventId.make(`event:item:${runId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: old,
    payload: {
      id: TurnItemId.make(`item:${runId}`),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "dynamic_tool",
      status,
      title: null,
      startedAt: old,
      completedAt: status === "completed" ? old : null,
      updatedAt: old,
      toolName: "background",
      input: persistent ? { persistent: true } : null,
      output: null,
    },
  });
});

it.effect(
  "sql: discovers settlement work with the same activity and background semantics as the shell",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const idle = yield* createThread("idle");
      const completed = yield* createThread("completed");
      yield* createRun(completed);
      for (const [name, overrides] of [
        ["archived", { archivedAt: old }],
        ["deleted", { deletedAt: old }],
        ["settled", { settledOverride: "settled" }],
        ["unsettled", { settledOverride: "active" }],
        ["pinned", { pinnedAt: old }],
        ["auto-settle-disabled", { autoSettleDisabledAt: old }],
      ] satisfies ReadonlyArray<readonly [string, Partial<OrchestrationV2AppThread>]>) {
        yield* createRun(yield* createThread(name, overrides));
      }
      for (const status of ["preparing", "starting", "running", "waiting"] as const) {
        yield* createRun(yield* createThread(status), status);
      }
      const queued = yield* createThread("queued");
      yield* createRun(queued, "queued");
      const blocked = yield* createThread("blocked");
      yield* store.apply({
        id: EventId.make("event:settlement:request"),
        type: "runtime-request.updated",
        threadId: blocked,
        occurredAt: old,
        payload: {
          id: RuntimeRequestId.make("request:settlement"),
          nodeId: NodeId.make("node:settlement"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "not_resumable", reason: "Process stopped" },
          createdAt: old,
          resolvedAt: null,
        },
      });
      const recent = yield* createThread("recent-message");
      yield* createRun(recent);
      yield* store.apply({
        id: EventId.make("event:settlement:message"),
        type: "message.updated",
        threadId: recent,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: MessageId.make("message:settlement:recent"),
          threadId: recent,
          runId: null,
          nodeId: null,
          role: "user",
          text: "Next turn",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      const snoozed = yield* createThread("snoozed", {
        snoozedUntil: DateTime.add(now, { days: 1 }),
        snoozedAt: now,
      });
      yield* createRun(snoozed);
      const woke = yield* createThread("woke", {
        snoozedUntil: DateTime.add(now, { days: 1 }),
        snoozedAt: DateTime.subtract(old, { days: 1 }),
      });
      yield* createRun(woke, "failed");
      const background = yield* createThread("idle-background");
      yield* createItem(background, yield* createRun(background), "idle");
      const persistent = yield* createThread("persistent-monitor");
      yield* createItem(persistent, yield* createRun(persistent), "running", true);
      const rolledBack = yield* createThread("rolled-back-background");
      yield* createItem(rolledBack, yield* createRun(rolledBack, "rolled_back"), "running");
      yield* createRun(rolledBack, "completed", 2);
      const roster = yield* createThread("provider-roster");
      yield* createRun(roster);
      yield* store.apply({
        id: EventId.make("event:settlement:roster"),
        type: "provider-thread.updated",
        threadId: roster,
        occurredAt: old,
        payload: {
          id: ProviderThreadId.make("provider-thread:settlement"),
          appThreadId: roster,
          ownerNodeId: null,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: old,
          updatedAt: old,
          pendingBackgroundTasks: [{ taskId: "running-task", kind: "subagent" }],
        },
      });
      // A scheduled check's blank reply is quiet; a report is not.
      const checks = new Map<string, ThreadId>();
      for (const [name, reply] of [
        ["quiet-check", " \n\t "],
        ["reported-check", "Host is offline."],
      ] as const) {
        const threadId = yield* createThread(name);
        const runId = yield* createRun(threadId);
        checks.set(name, threadId);
        for (const [id, role, text] of [
          [`message:${runId}`, "user", "Report outages only."],
          [`message:${runId}:reply`, "assistant", reply],
        ] as const) {
          yield* store.apply({
            id: EventId.make(`event:${id}`),
            type: "message.updated",
            threadId,
            occurredAt: old,
            payload: {
              createdBy: "agent",
              creationSource: "server",
              id: MessageId.make(id),
              threadId,
              runId,
              nodeId: null,
              role,
              text,
              attachments: [],
              streaming: false,
              ...(role === "user" ? { scheduledTaskId: ScheduledTaskId.make("task:check") } : {}),
              createdAt: old,
              updatedAt: old,
            },
          });
        }
      }
      const candidates = yield* store.getSettlementCandidates();
      const shell = yield* store.getShellSnapshot({ location: "active" });
      const eligible = candidates.filter((thread) =>
        ThreadSettlementService.isAutoSettlementCandidate(thread, DateTime.toEpochMillis(now)),
      );
      assert.deepEqual(
        new Set(eligible.map((thread) => thread.id)),
        new Set([
          idle,
          completed,
          queued,
          snoozed,
          woke,
          background,
          persistent,
          rolledBack,
          ...checks.values(),
        ]),
      );
      assert.deepEqual(
        candidates.filter((thread) => thread.latestRunQuiet).map((thread) => thread.id),
        [checks.get("quiet-check")],
      );
      assert.deepEqual(
        new Set(eligible.map((thread) => thread.id)),
        new Set(
          shell.threads
            .filter((thread) =>
              ThreadSettlementService.isAutoSettlementCandidate(
                thread,
                DateTime.toEpochMillis(now),
              ),
            )
            .map((thread) => thread.id),
        ),
      );
      for (const candidate of candidates) {
        const expected = shell.threads.find((thread) => thread.id === candidate.id)!;
        assert.deepEqual(candidate.pendingBackgroundTasks, expected.pendingBackgroundTasks);
        const memory = ProjectionStore.threadShellFromProjection(
          yield* store.getThreadProjection(candidate.id),
        );
        assert.deepEqual(
          [expected.latestRunQuiet, memory.latestRunQuiet],
          [candidate.latestRunQuiet, candidate.latestRunQuiet],
        );
        const settings = {
          pullRequest: null,
          nowMs: DateTime.toEpochMillis(now),
          autoSettleAfterDays: 7,
          autoSettleOnMerge: false,
        };
        assert.deepEqual(
          ThreadSettlementService.resolveAutoSettlementAt({ ...settings, thread: candidate }),
          ThreadSettlementService.resolveAutoSettlementAt({
            ...settings,
            thread: {
              ...expected,
              latestResumingMessageAt: candidate.latestResumingMessageAt,
            },
          }),
        );
      }
      assert.equal(
        DateTime.formatIso((yield* store.getThread(completed)).createdAt),
        DateTime.formatIso(old),
      );
      assert.equal(
        (yield* store.getThread(ThreadId.make("missing")).pipe(Effect.flip))._tag,
        "ProjectionStoreThreadNotFoundError",
      );
    }).pipe(Effect.provide(layerSql)),
);

// regression: #18386
it.effect("sql: blocked tool calls hold settlement until the user opens the thread", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const denied = yield* createThread("denied");
    const deniedRun = yield* createRun(denied, "completed", 1, { permissionDenied: true });
    const held = yield* createThread("denied-held-successor");
    const heldBehind = yield* createRun(held, "completed", 1, { permissionDenied: true });
    yield* createRun(held, "queued", 2, { queueHeld: true });
    const opened = yield* createThread("denied-opened", { lastVisitedAt: old });
    yield* createRun(opened, "completed", 1, { permissionDenied: true });
    const reopened = yield* createThread("denied-visited-before", {
      lastVisitedAt: DateTime.subtract(old, { minutes: 1 }),
    });
    yield* createRun(reopened, "completed", 1, { permissionDenied: true });
    const answered = yield* createThread("denied-answered");
    yield* createRun(answered, "completed", 1, { permissionDenied: true });
    const answer = yield* createRun(answered, "completed", 2);

    const captain = yield* createThread("captain", {
      captain: { promotedAt: DateTime.formatIso(old) },
    });

    const candidates = yield* store.getSettlementCandidates();
    // The sweep skips captains, so it has to be able to tell.
    assert.isDefined(candidates.find((thread) => thread.id === captain)?.captain);
    const settles = (threadId: ThreadId) =>
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: candidates.find((thread) => thread.id === threadId)!,
        pullRequest: null,
        nowMs: DateTime.toEpochMillis(now),
        autoSettleAfterDays: 7,
        autoSettleOnMerge: false,
      }) !== null;
    assert.deepEqual([denied, held, reopened, opened, answered].map(settles), [
      false,
      false,
      false,
      true,
      true,
    ]);
    // A delegated thread's outcome goes to its parent, so nobody has to open it.
    const blocked = candidates.find((thread) => thread.id === denied)!;
    const lineage = { ...blocked.lineage, relationshipToParent: "subagent" as const };
    assert.isTrue(
      ThreadSettlementService.isAutoSettlementCandidate(
        { ...blocked, lineage },
        DateTime.toEpochMillis(now),
      ),
    );

    const { threads } = yield* store.getShellSnapshot({ location: "active" });
    for (const [threadId, runId, permissionDenied] of [
      [denied, deniedRun, true],
      [held, heldBehind, true],
      [answered, answer, false],
    ] as const) {
      const memory = ProjectionStore.threadShellFromProjection(
        yield* store.getThreadProjection(threadId),
      );
      for (const shell of [threads.find((thread) => thread.id === threadId)!, memory]) {
        assert.equal(shell.latestRunId, runId);
        assert.equal(shell.latestRunPermissionDenied, permissionDenied);
      }
    }
  }).pipe(Effect.provide(layerSql)),
);

const pullRequestLink = (number: number) => ({
  host: "github.com",
  repository: "owner/repository",
  number,
  url: `https://github.com/owner/repository/pull/${number}`,
  source: "manual" as const,
  linkedAt: DateTime.formatIso(old),
  snapshot: null,
  stack: null,
});

it.effect("a shared branch lookup settles only threads that linked the PR before merge", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(now));
    const staleLookup = yield* Deferred.make<void>();
    const mergedLookup = yield* Deferred.make<void>();
    let stale = true;
    const mergedAt = DateTime.formatIso(DateTime.subtract(now, { hours: 2 }));
    const link = {
      ...pullRequestLink(42),
      source: "agent" as const,
      snapshot: {
        state: "merged" as const,
        title: "Branch change",
        headBranch: "feature",
        baseBranch: "main",
        isDraft: false,
        updatedAt: mergedAt,
        syncedAt: mergedAt,
        mergedAt,
      },
    };
    const dependencies = Layer.mergeAll(
      PendingSettleScripts.layer,
      pullRequestServiceTestLayer(),
      gitManagerTestLayer({
        branchPullRequest: () =>
          Deferred.succeed(stale ? staleLookup : mergedLookup, undefined).pipe(
            Effect.as({
              number: link.number,
              url: link.url,
              repositoryKey: `${link.host}/${link.repository}`,
              title: link.snapshot.title,
              headRef: "feature",
              baseRef: "main",
              updatedAt: mergedAt,
              ...(stale
                ? {
                    state: "closed" as const,
                    closedAt: DateTime.formatIso(DateTime.subtract(now, { hours: 3 })),
                  }
                : { state: "merged" as const, mergedAt }),
            }),
          ),
      }),
    ).pipe(
      Layer.provideMerge(
        makeMcpTestBaseLayer({
          settings: {
            sidebarAutoSettleOnMerge: false,
            sidebarAutoSettleAfterDays: 30,
            sidebarAutoSettleKeepPullRequests: true,
          },
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      yield* projects.create({
        projectId: ProjectId.make("project:settlement"),
        commandId: CommandId.make("settlement:project"),
        title: "Fork",
        workspaceRoot: yield* fs.makeTempDirectoryScoped(),
      });
      const unlinked = yield* createThread("unlinked");
      const owner = yield* createThread("owner", { pullRequests: [link] });
      const held = yield* createThread("held", { pullRequests: [link] });
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const canceled = { ...link, number: 43, url: pullRequestLink(43).url };
      const choose = (settleThread: boolean | null, pullRequests: ReadonlyArray<typeof link>) =>
        orchestrator.dispatch({
          type: "thread.pull-request.merge-settlement",
          commandId: CommandId.make(`merge-choice-${settleThread}-${pullRequests.length}`),
          threadId: held,
          pullRequests,
          settleThread,
        });
      yield* choose(null, [link]);
      yield* choose(false, [link]);
      yield* choose(true, [canceled]);
      yield* choose(null, [link, canceled]);
      assert.deepEqual(Object.values((yield* store.getThread(held)).settleOnMerge ?? {}), [false]);
      const missingTime = yield* createThread("missing-time", {
        pullRequests: [{ ...link, snapshot: { ...link.snapshot, mergedAt: null } }],
      });
      const late = yield* createThread("late", {
        pullRequests: [{ ...link, linkedAt: DateTime.formatIso(now) }],
      });
      const other = yield* createThread("other", {
        pullRequests: [
          {
            ...link,
            repository: "other/repository",
            url: "https://github.com/other/repository/pull/42",
          },
        ],
      });
      const unfinished = yield* createThread("unfinished", {
        pullRequests: [link, pullRequestLink(43)],
      });
      const stack = yield* createThread("stack", {
        settledOverride: "active",
        snoozedAt: DateTime.subtract(now, { hours: 1 }),
        snoozedUntil: DateTime.add(now, { hours: 1 }),
        pullRequests: [
          link,
          {
            ...pullRequestLink(43),
            source: "stack",
            snapshot: {
              ...link.snapshot,
              headBranch: "next",
              baseBranch: "feature",
              mergedAt: DateTime.formatIso(now),
            },
          },
        ],
      });
      const service = yield* ThreadSettlementService.make;
      yield* service.start();
      yield* Deferred.await(staleLookup);
      yield* service.drain;
      // A cached close before a reopen and merge must not bypass the merge setting.
      assert.isNull((yield* store.getThread(owner)).settledAt);

      stale = false;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ sidebarAutoSettleOnMerge: true });
      yield* Deferred.await(mergedLookup);
      yield* service.drain;
      const ids = [unlinked, owner, held, missingTime, late, other, unfinished, stack];
      const settled = yield* Effect.filter(ids, (id) =>
        store.getThread(id).pipe(Effect.map((thread) => thread.settledAt !== null)),
      );
      assert.deepEqual(settled, [owner, missingTime, stack]);
    }).pipe(Effect.provide(dependencies));
  }),
);

it.effect(
  "skips warning logs when automatic settlement branch lookup fails with unauthenticated provider",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const lookedUp = yield* Deferred.make<void>();
        const warnings: Array<unknown> = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        const dependencies = Layer.mergeAll(
          PendingSettleScripts.layer,
          pullRequestServiceTestLayer(),
          gitManagerTestLayer({
            branchPullRequest: (input) =>
              Deferred.succeed(lookedUp, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    new SourceControlProviderError({
                      provider: SourceControlProviderKind.make("github"),
                      operation: "listChangeRequests",
                      cwd: input.cwd,
                      reason: "unauthenticated",
                      detail: "No GitHub credential for github.com",
                    }),
                  ),
                ),
              ),
          }),
        ).pipe(
          Layer.provideMerge(
            makeMcpTestBaseLayer({
              settings: {
                sidebarAutoSettleOnMerge: true,
                sidebarAutoSettleAfterDays: null,
                sidebarAutoSettleKeepPullRequests: true,
              },
            }),
          ),
          Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
        );

        yield* Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const fs = yield* FileSystem.FileSystem;
          yield* projects.create({
            projectId: ProjectId.make("project:settlement"),
            commandId: CommandId.make("settlement:unauth:project"),
            title: "Unauth",
            workspaceRoot: yield* fs.makeTempDirectoryScoped(),
          });
          yield* createThread("unauth-branch", { branch: "feature/unauth" });
          const service = yield* ThreadSettlementService.make;
          yield* service.start();
          yield* Deferred.await(lookedUp);
          yield* service.drain;
        }).pipe(Effect.provide(dependencies));

        assert.deepEqual(warnings, []);
      }),
    ),
);

it.effect("leaves a delegated thread alone while it waits for its usage limit to reset", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(now));
    const lookedUp = yield* Deferred.make<void>();
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    const dependencies = Layer.mergeAll(
      PendingSettleScripts.layer,
      pullRequestServiceTestLayer(),
      gitManagerTestLayer({
        branchPullRequest: () => Deferred.succeed(lookedUp, undefined).pipe(Effect.as(null)),
      }),
    ).pipe(
      Layer.provideMerge(
        makeMcpTestBaseLayer({
          settings: { sidebarAutoSettleOnMerge: true, sidebarAutoSettleAfterDays: null },
        }),
      ),
      Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
    );
    yield* Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      yield* projects.create({
        projectId: ProjectId.make("project:settlement"),
        commandId: CommandId.make("settlement:limited:project"),
        title: "Limited",
        workspaceRoot: yield* fs.makeTempDirectoryScoped(),
      });
      const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
      // Its branch lookup runs after the sweep has tried to settle the delegated threads.
      const parent = yield* createThread("limited-parent");
      const createLimitedChild = Effect.fn(function* (name: string, autoResume: boolean) {
        const runId = RunId.make(`run:thread:settlement:${name}:1`);
        const child = yield* createThread(name, {
          lineage: {
            parentThreadId: parent,
            relationshipToParent: "subagent",
            rootThreadId: parent,
          },
          limitRecovery: { runId, resetAt, autoResume, snooze: false },
        });
        assert.equal(yield* createRun(child, "failed"), runId);
        yield* store.apply({
          id: EventId.make(`event:limit:${runId}`),
          type: "turn-item.updated",
          threadId: child,
          occurredAt: old,
          payload: {
            id: TurnItemId.make(`limit:${runId}`),
            type: "error",
            threadId: child,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: "Usage limit reached",
            startedAt: old,
            completedAt: old,
            updatedAt: old,
            failure: {
              class: "usage_limit",
              message: "Plan limit reached.",
              code: "usageLimitExceeded",
              retryable: null,
              resetAt,
            },
          },
        });
        return child;
      });
      const waiting = yield* createLimitedChild("limited-waiting", true);
      const stopped = yield* createLimitedChild("limited-stopped", false);

      const service = yield* ThreadSettlementService.make;
      yield* service.start();
      yield* Deferred.await(lookedUp);
      yield* service.drain;

      assert.isNull((yield* store.getThread(waiting)).settledOverride);
      assert.equal((yield* store.getThread(stopped)).settledOverride, "settled");
    }).pipe(Effect.provide(dependencies));
    assert.deepEqual(warnings, []);
  }),
);

it.effect("sql: lists only active threads with pull request links, oldest first", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* createThread("no-links");
    yield* createThread("empty-links", { pullRequests: [] });
    const archived = yield* createThread("archived-link", {
      archivedAt: old,
      pullRequests: [pullRequestLink(1)],
    });
    const settled = yield* createThread("settled-link", {
      settledOverride: "settled",
      settledAt: old,
      updatedAt: DateTime.subtract(now, { days: 12 }),
      pullRequests: [pullRequestLink(2)],
    });
    const open = yield* createThread("open-link", {
      pullRequests: [pullRequestLink(3), pullRequestLink(4)],
    });

    const statements: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string") statements.push(query);
        };
        return span;
      },
    });
    const threads = yield* store.getThreadsWithPullRequests().pipe(Effect.withTracer(tracer));
    const withArchived = yield* store
      .getThreadsWithPullRequests(undefined, { includeArchived: true })
      .pipe(Effect.withTracer(tracer));
    const sweepQueries = statements.filter((statement) =>
      statement.includes("FROM orchestration_v2_projection_threads"),
    );
    assert.lengthOf(sweepQueries, 2);
    const sql = yield* SqlClient.SqlClient;
    // Both sweeps walk the pull request index in order instead of scanning and sorting every thread.
    for (const sweepQuery of sweepQueries) {
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${sweepQuery}`,
      ))
        .map((row) => row.detail)
        .join("\n");
      assert.include(plan, "orchestration_v2_projection_threads_pull_requests_idx");
      assert.notInclude(plan, "TEMP B-TREE");
    }
    assert.deepEqual(
      threads.map((thread) => [thread.id, thread.settledOverride, thread.pullRequests?.length]),
      [
        [settled, "settled", 1],
        [open, null, 2],
      ],
    );
    assert.deepEqual(
      (yield* store.getThreadsWithPullRequests(open)).map((thread) => thread.id),
      [open],
    );
    assert.deepEqual(
      withArchived.map((thread) => thread.id),
      [settled, archived, open],
    );
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: pull request sweeps decode only threads written since the last read", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const unchanged = yield* createThread("sweep-unchanged", {
      pullRequests: [pullRequestLink(1)],
    });
    const changed = yield* createThread("sweep-changed", { pullRequests: [pullRequestLink(2)] });
    const archived = yield* createThread("sweep-archived", {
      archivedAt: old,
      pullRequests: [pullRequestLink(3)],
    });
    const byId = (threads: ReadonlyArray<ProjectionStore.ProjectionThreadPullRequests>) =>
      new Map(threads.map((thread) => [thread.id, thread]));

    const first = byId(yield* store.getThreadsWithPullRequests());
    const withArchived = byId(
      yield* store.getThreadsWithPullRequests(undefined, { includeArchived: true }),
    );
    // The other variant reuses rows it shares with the active read.
    assert.strictEqual(withArchived.get(unchanged), first.get(unchanged));
    assert.isDefined(withArchived.get(archived));

    yield* createThread("sweep-changed", {
      pullRequests: [pullRequestLink(2), pullRequestLink(4)],
    });
    const sweepSpans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "ProjectionStore.getThreadsWithPullRequests") sweepSpans.push(span);
        return span;
      },
    });
    const second = byId(yield* store.getThreadsWithPullRequests().pipe(Effect.withTracer(tracer)));
    assert.deepEqual(
      [
        "orchestration_v2.projection_row_count",
        "orchestration_v2.decode_cache_hit_count",
        "orchestration_v2.decode_cache_miss_count",
      ].map((key) => sweepSpans[0]?.attributes.get(key)),
      [2, 1, 1],
    );
    assert.strictEqual(second.get(unchanged), first.get(unchanged));
    assert.notStrictEqual(second.get(changed), first.get(changed));
    assert.deepEqual(
      second.get(changed)?.pullRequests?.map((link) => link.number),
      [2, 4],
    );
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: a subagent thread becomes a candidate once its parent is done", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("subagent-parent");
    const child = yield* createThread("subagent-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const ids = () =>
      store.getSettlementCandidates().pipe(Effect.map((rows) => rows.map((row) => row.id)));
    assert.deepEqual(yield* ids(), [parent]);

    const parentThread = yield* store.getThread(parent);
    for (const [type, overrides] of [
      ["thread.settled", { settledOverride: "settled", settledAt: now }],
      ["thread.archived", { archivedAt: now }],
      ["thread.deleted", { deletedAt: now }],
    ] satisfies ReadonlyArray<
      readonly [
        "thread.settled" | "thread.archived" | "thread.deleted",
        Partial<OrchestrationV2AppThread>,
      ]
    >) {
      yield* store.apply({
        id: EventId.make(`event:settlement:subagent-parent:${type}`),
        type,
        threadId: parent,
        occurredAt: now,
        payload: { ...parentThread, ...overrides, updatedAt: now },
      });
      assert.deepEqual(yield* ids(), [child]);
    }
    const orphan = yield* createThread("orphan", {
      lineage: {
        parentThreadId: ThreadId.make("missing-parent"),
        relationshipToParent: "subagent",
        rootThreadId: parent,
      },
    });
    assert.deepEqual(new Set(yield* ids()), new Set([child, orphan]));
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: a finished subagent waits for its active parent to hold the result", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("result-parent");
    const child = yield* createThread("result-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const ids = () =>
      store.getSettlementCandidates().pipe(Effect.map((rows) => rows.map((row) => row.id)));
    assert.deepEqual(yield* ids(), [parent]);

    const taskId = NodeId.make("node:result-task");
    for (const state of ["pending", "delivered"] as const) {
      yield* store.apply({
        id: EventId.make(`event:settlement:result-task:${state}`),
        type: "subagent.updated",
        threadId: parent,
        nodeId: taskId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: taskId,
          threadId: parent,
          runId: null,
          parentNodeId: NodeId.make("node:result-parent"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerThreadId: null,
          childThreadId: child,
          nativeTaskRef: null,
          prompt: "Reply PONG",
          title: null,
          model: null,
          completionDelivery: { state, observedByRunId: null },
          status: "completed",
          result: "PONG",
          startedAt: old,
          completedAt: old,
          updatedAt: now,
        },
      });
      if (state === "pending") {
        yield* createRun(child, "completed");
        assert.deepEqual(yield* ids(), [parent]);
      }
    }
    assert.deepEqual(new Set(yield* ids()), new Set([parent, child]));
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: a native subagent that went idle after reporting back can settle", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("native-idle-parent");
    const child = yield* createThread("native-idle-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const ids = () =>
      store.getSettlementCandidates().pipe(Effect.map((rows) => rows.map((row) => row.id)));
    const taskId = NodeId.make("node:native-idle-task");
    for (const completedAt of [null, old]) {
      yield* store.apply({
        id: EventId.make(`event:settlement:native-idle-task:${completedAt === null}`),
        type: "subagent.updated",
        threadId: parent,
        nodeId: taskId,
        driver: ProviderDriverKind.make("antigravity"),
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: taskId,
          threadId: parent,
          runId: null,
          parentNodeId: NodeId.make("node:native-idle-parent"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("antigravity"),
          providerInstanceId,
          providerThreadId: null,
          childThreadId: child,
          nativeTaskRef: null,
          prompt: "Research the bug",
          title: null,
          model: null,
          status: "idle",
          result: "Found it.",
          startedAt: old,
          completedAt,
          updatedAt: now,
        },
      });
      if (completedAt === null) assert.deepEqual(yield* ids(), [parent]);
    }
    assert.deepEqual(new Set(yield* ids()), new Set([parent, child]));
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: settlement candidate sweep walks active shell index without temp sort", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* createThread("archived-thread", { archivedAt: old });
    yield* createThread("settled-thread", { settledOverride: "settled", settledAt: old });
    yield* createThread("pinned-thread", { pinnedAt: old });
    const older = yield* createThread("eligible-older", { updatedAt: old });
    const newer = yield* createThread("eligible-newer", { updatedAt: now });

    const statements: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string") statements.push(query);
        };
        return span;
      },
    });
    const sweep = yield* store.getSettlementCandidates().pipe(Effect.withTracer(tracer));
    const single = yield* store.getSettlementCandidates(newer).pipe(Effect.withTracer(tracer));

    const candidateQueries = statements.filter((statement) =>
      statement.includes("FROM orchestration_v2_projection_threads t"),
    );
    assert.lengthOf(candidateQueries, 2);

    const sql = yield* SqlClient.SqlClient;
    const sweepPlan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${candidateQueries[0]!}`,
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.include(sweepPlan, "orchestration_v2_projection_threads_active_shell_idx");
    assert.notInclude(sweepPlan, "TEMP B-TREE");

    const singlePlan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${candidateQueries[1]!}`,
      [newer],
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.include(singlePlan, "SEARCH t USING INDEX");
    assert.notInclude(singlePlan, "TEMP B-TREE");

    assert.deepEqual(
      sweep.map((thread) => thread.id),
      [older, newer],
    );
    assert.deepEqual(
      single.map((thread) => thread.id),
      [newer],
    );
  }).pipe(Effect.provide(layerSql)),
);

it.effect(
  "settle script skips writing on reopen, clears held state on unsettle, and runs when parent is deleted",
  () =>
    Effect.gen(function* () {
      const shellPromptOpened = yield* Deferred.make<void>();
      const releaseShellPrompt = yield* Deferred.make<void>();
      const writeDecision = yield* Deferred.make<boolean>();
      const childSettleStarted = yield* Deferred.make<string>();
      const heldParked = yield* Deferred.make<void>();
      const heldCleared = yield* Deferred.make<void>();
      const heldA = ThreadId.make("thread:held-a");
      let mode: "hold-reopen" | "record-child" = "hold-reopen";

      const scriptRunnerLayer = Layer.succeed(
        ProjectSetupScriptRunner.ProjectSetupScriptRunner,
        ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
          runForThread: (input) => {
            if (mode === "hold-reopen") {
              const commandWritten = Deferred.succeed(shellPromptOpened, undefined).pipe(
                Effect.andThen(Deferred.await(releaseShellPrompt)),
                Effect.andThen(input.canWriteCommand ?? Effect.succeed(true)),
                Effect.tap((allowed) => Deferred.succeed(writeDecision, allowed)),
              );
              return Effect.succeed({
                status: "started" as const,
                scriptId: "settle",
                scriptName: "Settle",
                scriptCommand: "echo teardown",
                terminalId: "settle-terminal",
                cwd: input.worktreePath,
                async: false,
                commandWritten,
              });
            }
            return Deferred.succeed(childSettleStarted, input.threadId).pipe(
              Effect.as({ status: "no-script" as const }),
            );
          },
        }),
      );

      const observedPendingLayer = Layer.effect(
        PendingSettleScripts.PendingSettleScripts,
        Effect.map(PendingSettleScripts.PendingSettleScripts, (real) =>
          PendingSettleScripts.PendingSettleScripts.of({
            ...real,
            track: (threadId) => (effect) =>
              real
                .track(threadId)(effect)
                .pipe(
                  Effect.ensuring(
                    threadId === heldA ? Deferred.succeed(heldParked, undefined) : Effect.void,
                  ),
                ),
            clearUnsettled: (threadId) =>
              real
                .clearUnsettled(threadId)
                .pipe(
                  Effect.tap(() =>
                    threadId === heldA ? Deferred.succeed(heldCleared, undefined) : Effect.void,
                  ),
                ),
          }),
        ),
      ).pipe(Layer.provide(PendingSettleScripts.layer));

      const dependencies = Layer.mergeAll(
        observedPendingLayer,
        pullRequestServiceTestLayer(),
        gitManagerTestLayer(),
        scriptRunnerLayer,
      ).pipe(Layer.provideMerge(makeMcpTestBaseLayer()));

      yield* Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped();
        const worktreeReopen = yield* fs.makeTempDirectoryScoped();
        const worktreeHeld = yield* fs.makeTempDirectoryScoped();
        const worktreeFork = yield* fs.makeTempDirectoryScoped();

        yield* projects.create({
          projectId: ProjectId.make("project:settlement"),
          commandId: CommandId.make("settlement:settle-script:project"),
          title: "Settle Script",
          workspaceRoot,
        });

        const service = yield* ThreadSettlementService.make;
        yield* service.start();

        const createOrchestrated = (id: string, worktreePath: string) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd:create:${id}`),
            threadId: ThreadId.make(id),
            projectId: ProjectId.make("project:settlement"),
            title: id,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature",
            worktreePath,
            createdBy: "user",
            creationSource: "web",
          });

        // 1) Reopen while shell prompt readiness is waiting must block the teardown command write.
        const reopenId = ThreadId.make("thread:reopen-race");
        yield* createOrchestrated(reopenId, worktreeReopen);
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:settle:reopen"),
          threadId: reopenId,
        });
        yield* Deferred.await(shellPromptOpened);
        yield* orchestrator.dispatch({
          type: "thread.unsettle",
          commandId: CommandId.make("cmd:unsettle:reopen"),
          threadId: reopenId,
          reason: "user",
        });
        yield* Deferred.succeed(releaseShellPrompt, undefined);
        assert.isFalse(yield* Deferred.await(writeDecision));

        // 2) Unsettling a held thread in a shared worktree clears pending settle state.
        const heldB = ThreadId.make("thread:held-b");
        yield* createOrchestrated(heldA, worktreeHeld);
        yield* createOrchestrated(heldB, worktreeHeld);
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:settle:held-a"),
          threadId: heldA,
        });
        yield* Deferred.await(heldParked);
        assert.isTrue(pending.has(heldA));
        assert.isTrue(yield* pending.isPersisted(heldA));
        yield* orchestrator.dispatch({
          type: "thread.unsettle",
          commandId: CommandId.make("cmd:unsettle:held-a"),
          threadId: heldA,
          reason: "user",
        });
        yield* Deferred.await(heldCleared);
        assert.isFalse(pending.has(heldA));
        assert.isFalse(yield* pending.isPersisted(heldA));

        // 3) Deleting a parent without settling allows its remaining fork to run the settle script.
        mode = "record-child";
        const parentId = ThreadId.make("thread:deleted-parent");
        const forkId = ThreadId.make("thread:surviving-fork");
        yield* createOrchestrated(parentId, worktreeFork);
        yield* createThread("surviving-fork", {
          id: forkId,
          worktreePath: worktreeFork,
          lineage: {
            parentThreadId: parentId,
            relationshipToParent: "fork",
            rootThreadId: parentId,
          },
        });
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("cmd:delete:parent"),
          threadId: parentId,
        });
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:settle:fork"),
          threadId: forkId,
        });
        assert.equal(yield* Deferred.await(childSettleStarted), forkId);
      }).pipe(Effect.provide(dependencies), Effect.scoped);
    }),
);

it.effect(
  "pinning clears held settle scripts, read failures dequeue instead of stranding, and authorization uses one atomic snapshot",
  () =>
    Effect.gen(function* () {
      const heldPinnedA = ThreadId.make("thread:pin-held-a");
      const heldPinnedB = ThreadId.make("thread:pin-held-b");
      const readFailId = ThreadId.make("thread:read-fail");
      const atomicChildId = ThreadId.make("thread:atomic-child");
      const atomicParentId = ThreadId.make("thread:atomic-parent");

      const pinnedHeldParked = yield* Deferred.make<void>();
      const pinnedHeldCleared = yield* Deferred.make<void>();
      const readFailShellOpened = yield* Deferred.make<void>();
      const releaseReadFailPrompt = yield* Deferred.make<void>();
      const readFailWriteDecision = yield* Deferred.make<boolean>();
      const readFailDequeued = yield* Deferred.make<void>();
      const readFailTrackedDone = yield* Deferred.make<void>();
      const atomicShellOpened = yield* Deferred.make<void>();
      const releaseAtomicPrompt = yield* Deferred.make<void>();
      const atomicWriteDecision = yield* Deferred.make<boolean>();
      const cancelShellOpened = yield* Deferred.make<void>();
      const cancelCalled = yield* Deferred.make<void>();
      const raceSnapshotEntered = yield* Deferred.make<void>();
      const releaseRaceSnapshot = yield* Deferred.make<void>();
      const raceRetriedRun = yield* Deferred.make<void>();
      const cancelPinId = ThreadId.make("thread:cancel-pin");
      const raceHeldA = ThreadId.make("thread:race-held-a");
      const raceHeldB = ThreadId.make("thread:race-held-b");
      const damagedAuthId = ThreadId.make("thread:damaged-auth");
      const damagedOtherId = ThreadId.make("thread:damaged-other");
      const damagedAuthShellOpened = yield* Deferred.make<void>();
      const releaseDamagedAuthPrompt = yield* Deferred.make<void>();
      const damagedAuthWriteDecision = yield* Deferred.make<boolean>();

      let failNextAuthSnapshot = false;
      let pauseFirstRaceSnapshot = true;
      let parentLookupsDuringAuth = 0;
      let trackingParentLookups = false;
      let atomicSnapshotReads = 0;

      const scriptRunnerLayer = Layer.succeed(
        ProjectSetupScriptRunner.ProjectSetupScriptRunner,
        ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
          runForThread: (input) => {
            if (input.threadId === readFailId) {
              const commandWritten = Deferred.succeed(readFailShellOpened, undefined).pipe(
                Effect.andThen(Deferred.await(releaseReadFailPrompt)),
                Effect.andThen(input.canWriteCommand ?? Effect.succeed(true)),
                Effect.tap((allowed) => Deferred.succeed(readFailWriteDecision, allowed)),
              );
              return Effect.succeed({
                status: "started" as const,
                scriptId: "settle",
                scriptName: "Settle",
                scriptCommand: "echo teardown",
                terminalId: "settle-read-fail",
                cwd: input.worktreePath,
                async: false,
                commandWritten,
              });
            }
            if (input.threadId === atomicChildId) {
              const commandWritten = Deferred.succeed(atomicShellOpened, undefined).pipe(
                Effect.andThen(Deferred.await(releaseAtomicPrompt)),
                Effect.tap(() => Effect.sync(() => (trackingParentLookups = true))),
                Effect.andThen(input.canWriteCommand ?? Effect.succeed(true)),
                Effect.ensuring(Effect.sync(() => (trackingParentLookups = false))),
                Effect.tap((allowed) => Deferred.succeed(atomicWriteDecision, allowed)),
              );
              return Effect.succeed({
                status: "started" as const,
                scriptId: "settle",
                scriptName: "Settle",
                scriptCommand: "echo teardown",
                terminalId: "settle-atomic",
                cwd: input.worktreePath,
                async: false,
                commandWritten,
              });
            }
            if (input.threadId === cancelPinId) {
              return Deferred.succeed(cancelShellOpened, undefined).pipe(
                Effect.as({
                  status: "started" as const,
                  scriptId: "settle",
                  scriptName: "Settle",
                  scriptCommand: "echo teardown",
                  terminalId: "settle-cancel-pin",
                  cwd: input.worktreePath,
                  async: false,
                  commandWritten: Deferred.await(cancelCalled).pipe(Effect.as(false)),
                  cancelBeforeWrite: Deferred.succeed(cancelCalled, undefined).pipe(Effect.asVoid),
                }),
              );
            }
            if (input.threadId === raceHeldA) {
              return Deferred.succeed(raceRetriedRun, undefined).pipe(
                Effect.as({ status: "no-script" as const }),
              );
            }
            if (input.threadId === damagedAuthId) {
              const commandWritten = Deferred.succeed(damagedAuthShellOpened, undefined).pipe(
                Effect.andThen(Deferred.await(releaseDamagedAuthPrompt)),
                Effect.andThen(input.canWriteCommand ?? Effect.succeed(true)),
                Effect.tap((allowed) => Deferred.succeed(damagedAuthWriteDecision, allowed)),
              );
              return Effect.succeed({
                status: "started" as const,
                scriptId: "settle",
                scriptName: "Settle",
                scriptCommand: "echo teardown",
                terminalId: "settle-damaged-auth",
                cwd: input.worktreePath,
                async: false,
                commandWritten,
              });
            }
            return Effect.succeed({ status: "no-script" as const });
          },
        }),
      );

      const observedPendingLayer = Layer.effect(
        PendingSettleScripts.PendingSettleScripts,
        Effect.map(PendingSettleScripts.PendingSettleScripts, (real) =>
          PendingSettleScripts.PendingSettleScripts.of({
            ...real,
            track: (threadId) => (effect) =>
              real
                .track(threadId)(effect)
                .pipe(
                  Effect.ensuring(
                    threadId === heldPinnedA
                      ? Deferred.succeed(pinnedHeldParked, undefined)
                      : threadId === readFailId
                        ? Deferred.succeed(readFailTrackedDone, undefined)
                        : Effect.void,
                  ),
                ),
            clearUnsettled: (threadId) =>
              real
                .clearUnsettled(threadId)
                .pipe(
                  Effect.tap(() =>
                    threadId === heldPinnedA
                      ? Deferred.succeed(pinnedHeldCleared, undefined)
                      : Effect.void,
                  ),
                ),
            settle: (threadId, settledAt) =>
              real
                .settle(threadId, settledAt)
                .pipe(
                  Effect.tap(() =>
                    threadId === readFailId
                      ? Deferred.succeed(readFailDequeued, undefined)
                      : Effect.void,
                  ),
                ),
          }),
        ),
      ).pipe(Layer.provide(PendingSettleScripts.layer));

      const baseLayer = makeMcpTestBaseLayer();
      const dependencies = Layer.mergeAll(
        observedPendingLayer,
        pullRequestServiceTestLayer(),
        gitManagerTestLayer(),
        scriptRunnerLayer,
      ).pipe(Layer.provideMerge(baseLayer));

      yield* Effect.gen(function* () {
        const projects = yield* ProjectService.ProjectService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        const realProjections = yield* ProjectionStore.ProjectionStoreV2;
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped();
        const worktreePin = yield* fs.makeTempDirectoryScoped();
        const worktreeFail = yield* fs.makeTempDirectoryScoped();
        const worktreeAtomic = yield* fs.makeTempDirectoryScoped();
        const worktreeCancel = yield* fs.makeTempDirectoryScoped();
        const worktreeRace = yield* fs.makeTempDirectoryScoped();
        const worktreeDamaged = yield* fs.makeTempDirectoryScoped();
        const sql = yield* SqlClient.SqlClient;

        yield* projects.create({
          projectId: ProjectId.make("project:settlement"),
          commandId: CommandId.make("settlement:rattle:project"),
          title: "Settle Rattle",
          workspaceRoot,
        });

        const wrappedProjections = ProjectionStore.ProjectionStoreV2.of({
          ...realProjections,
          getThread: (threadId) => {
            if (trackingParentLookups && threadId === atomicParentId) {
              parentLookupsDuringAuth += 1;
            }
            return realProjections.getThread(threadId);
          },
          getSettleWorktreeSnapshot: (input) =>
            Effect.gen(function* () {
              if (input.threadId === atomicChildId) {
                atomicSnapshotReads += 1;
              }
              if (input.threadId === readFailId && failNextAuthSnapshot) {
                failNextAuthSnapshot = false;
                return yield* new ProjectionStore.ProjectionStoreReadError({
                  threadId: input.threadId,
                  cause: new SqlError.SqlError({
                    reason: new SqlError.UnknownError({
                      cause: new Error("transient database failure"),
                    }),
                  }),
                });
              }
              const snapshot = yield* realProjections.getSettleWorktreeSnapshot(input);
              if (input.threadId === raceHeldA && pauseFirstRaceSnapshot) {
                pauseFirstRaceSnapshot = false;
                yield* Deferred.succeed(raceSnapshotEntered, undefined);
                yield* Deferred.await(releaseRaceSnapshot);
              }
              return snapshot;
            }),
        });
        const service = yield* ThreadSettlementService.make.pipe(
          Effect.provideService(ProjectionStore.ProjectionStoreV2, wrappedProjections),
        );
        yield* service.start();

        const createOrchestrated = (id: ThreadId, worktreePath: string) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd:create:${id}`),
            threadId: id,
            projectId: ProjectId.make("project:settlement"),
            title: id,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature",
            worktreePath,
            createdBy: "user",
            creationSource: "web",
          });

        yield* createOrchestrated(heldPinnedA, worktreePin);
        yield* createOrchestrated(heldPinnedB, worktreePin);
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:settle:pin-held-a"),
          threadId: heldPinnedA,
        });
        yield* Deferred.await(pinnedHeldParked);
        assert.isTrue(pending.has(heldPinnedA));
        assert.isTrue(yield* pending.isPersisted(heldPinnedA));
        yield* orchestrator.dispatch({
          type: "thread.pin",
          commandId: CommandId.make("cmd:pin:pin-held-a"),
          threadId: heldPinnedA,
        });
        yield* Deferred.await(pinnedHeldCleared);
        assert.isFalse(pending.has(heldPinnedA));
        assert.isFalse(yield* pending.isPersisted(heldPinnedA));

        yield* createOrchestrated(readFailId, worktreeFail);
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:settle:read-fail"),
          threadId: readFailId,
        });
        yield* Deferred.await(readFailShellOpened);
        failNextAuthSnapshot = true;
        yield* Deferred.succeed(releaseReadFailPrompt, undefined);
        assert.isFalse(yield* Deferred.await(readFailWriteDecision));
        yield* Deferred.await(readFailDequeued);
        yield* Deferred.await(readFailTrackedDone);
        assert.isFalse(pending.has(readFailId));
        assert.isFalse(yield* pending.isPersisted(readFailId));

        yield* createOrchestrated(atomicParentId, workspaceRoot);
        yield* createThread("atomic-child", {
          id: atomicChildId,
          worktreePath: worktreeAtomic,
          lineage: {
            parentThreadId: atomicParentId,
            relationshipToParent: "fork",
            rootThreadId: atomicParentId,
          },
        });
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:settle:atomic-child"),
          threadId: atomicChildId,
        });
        yield* Deferred.await(atomicShellOpened);
        assert.equal(atomicSnapshotReads, 1);
        yield* Deferred.succeed(releaseAtomicPrompt, undefined);
        assert.isTrue(yield* Deferred.await(atomicWriteDecision));
        assert.equal(atomicSnapshotReads, 2);
        assert.equal(parentLookupsDuringAuth, 0);

        // Pinning while a settle shell awaits startup readiness cancels it immediately.
        yield* createOrchestrated(cancelPinId, worktreeCancel);
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:settle:cancel-pin"),
          threadId: cancelPinId,
        });
        yield* Deferred.await(cancelShellOpened);
        yield* orchestrator.dispatch({
          type: "thread.pin",
          commandId: CommandId.make("cmd:pin:cancel-pin"),
          threadId: cancelPinId,
        });
        yield* Deferred.await(cancelCalled);

        // Peer leaving while a worktree snapshot read is in flight triggers a retry instead of stranding.
        yield* createOrchestrated(raceHeldA, worktreeRace);
        yield* createOrchestrated(raceHeldB, worktreeRace);
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:settle:race-held-a"),
          threadId: raceHeldA,
        });
        yield* Deferred.await(raceSnapshotEntered);
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("cmd:delete:race-held-b"),
          threadId: raceHeldB,
        });
        yield* Deferred.succeed(releaseRaceSnapshot, undefined);
        yield* Deferred.await(raceRetriedRun);

        // A damaged open thread row appearing before command write authorization holds the script.
        yield* createOrchestrated(damagedAuthId, worktreeDamaged);
        yield* createOrchestrated(damagedOtherId, "/worktrees/unrelated");
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("cmd:settle:damaged-auth"),
          threadId: damagedAuthId,
        });
        yield* Deferred.await(damagedAuthShellOpened);
        yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}'
          WHERE thread_id = ${damagedOtherId}`;
        yield* Deferred.succeed(releaseDamagedAuthPrompt, undefined);
        assert.isFalse(yield* Deferred.await(damagedAuthWriteDecision));
        assert.isTrue(yield* pending.isPersisted(damagedAuthId));
      }).pipe(Effect.provide(dependencies), Effect.scoped);
    }),
);

it.effect("auto-settle keeps a watched pull request and its held wake", () =>
  Effect.gen(function* () {
    // Set before the layer builds, or its periodic work replays every tick up to now.
    yield* TestClock.setTime(DateTime.toEpochMillis(now));
    yield* Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const watch = {
        startedAt: DateTime.formatIso(old),
        headSha: "abc123",
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: DateTime.formatIso(old),
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const threadId = yield* createThread("auto-settle-watched", {
        pullRequests: [{ ...pullRequestLink(42), watch }],
      });
      yield* createRun(threadId, "completed", 1);
      const wakeRunId = yield* createRun(threadId, "queued", 2, { queueHeld: true });
      yield* store.apply({
        id: EventId.make(`event:message:${wakeRunId}`),
        type: "message.updated",
        threadId,
        occurredAt: old,
        payload: {
          createdBy: "agent",
          creationSource: "server",
          id: MessageId.make(`message:${wakeRunId}`),
          threadId,
          runId: wakeRunId,
          nodeId: null,
          role: "user",
          text: "Automatic wake",
          attachments: [],
          streaming: false,
          scheduledTaskId: ScheduledTaskId.make("task:watched"),
          createdAt: old,
          updatedAt: old,
        },
      });

      const rejected = yield* orchestrator
        .dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("auto-settle:watched"),
          threadId,
          snapshotAt: (yield* store.getThread(threadId)).updatedAt,
          settledAt: old,
        })
        .pipe(Effect.flip);
      assert.instanceOf(rejected, Orchestrator.OrchestratorDispatchError);

      const projection = yield* store.getThreadProjection(threadId);
      assert.isNull(projection.thread.settledOverride);
      assert.isDefined(projection.thread.pullRequests?.[0]?.watch);
      assert.equal(projection.runs.find((run) => run.id === wakeRunId)?.status, "queued");
    }).pipe(Effect.provide(makeMcpTestBaseLayer()));
  }),
);
