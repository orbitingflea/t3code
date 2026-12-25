import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CommandId, IsoDateTime, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { HIDDEN_THREAD_TAG, isHiddenThread } from "@t3tools/contracts/fork/sidebarHidden";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2Command,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import {
  loadShellUnlessResumable,
  toShellApplicationEvent,
} from "../../orchestration-v2/ShellStream.ts";
import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import type { CommandBuilder } from "../../../testkit/story/ThreadCommands.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { subscribeOrchestrationV2Shell } from "../../ws.ts";
import {
  SIDEBAR_HIDDEN_MIGRATION_KEY,
  SIDEBAR_HIDDEN_SYNC_MIGRATION_KEY,
  initialForkThreadTags,
  resolveInitialThreadHidden,
  shouldBackfillMigratedHiddenThreadPayload,
  shouldMigrateLegacyThreadPayloadToHidden,
} from "./SidebarHidden.ts";
import {
  makeLegacySidebarHiddenMigrationCommandId,
  migrateLegacySidebarHiddenThreads,
} from "./SidebarHiddenMigration.ts";

const makeCustomCommand = (
  threadId: ThreadId,
  label: string,
  build: (
    ctx: Parameters<Extract<CommandBuilder, { peerId?: undefined }>["build"]>[0],
    id: ThreadId,
  ) => OrchestrationV2Command,
): CommandBuilder => ({
  _tag: "CommandBuilder",
  label,
  threadId,
  build: (ctx, resolvedId) => Effect.succeed(build(ctx, resolvedId)),
});

const createThreadWith = (
  threadId: ThreadId,
  options: {
    readonly createdBy: "user" | "agent";
    readonly hidden?: boolean;
  },
): CommandBuilder =>
  makeCustomCommand(threadId, `create(${options.createdBy})`, (ctx, resolvedId) => ({
    type: "thread.create",
    createdBy: options.createdBy,
    creationSource: options.createdBy === "agent" ? "mcp" : "web",
    commandId: ctx.nextCommandId("create"),
    threadId: resolvedId,
    projectId: ctx.defaultProjectId,
    title: `Thread ${resolvedId}`,
    modelSelection: ctx.defaultModel,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(options.hidden === undefined ? {} : { hidden: options.hidden }),
  }));

const setHiddenTag = (threadId: ThreadId, tagged: boolean): CommandBuilder =>
  makeCustomCommand(threadId, tagged ? "hide" : "unhide", (ctx, resolvedId) => ({
    type: "thread.tag.set",
    commandId: ctx.nextCommandId(tagged ? "hide" : "unhide"),
    threadId: resolvedId,
    tag: HIDDEN_THREAD_TAG,
    tagged,
  }));

const pinThread = (threadId: ThreadId, orderKey?: string): CommandBuilder =>
  makeCustomCommand(threadId, "pin", (ctx, resolvedId) => ({
    type: "thread.pin",
    commandId: ctx.nextCommandId("pin"),
    threadId: resolvedId,
    ...(orderKey === undefined ? {} : { orderKey }),
  }));

const snoozeThread = (threadId: ThreadId, snoozedUntil: string): CommandBuilder =>
  makeCustomCommand(threadId, "snooze", (ctx, resolvedId) => ({
    type: "thread.snooze",
    commandId: ctx.nextCommandId("snooze"),
    threadId: resolvedId,
    snoozedUntil: IsoDateTime.make(snoozedUntil),
  }));

describe("fork/sidebarHidden unit helpers", () => {
  it("defaults hidden to true for agents and false for users unless explicitly overridden", () => {
    assert.isFalse(resolveInitialThreadHidden({ createdBy: "user" }));
    assert.isTrue(resolveInitialThreadHidden({ createdBy: "user", hidden: true }));
    assert.isTrue(resolveInitialThreadHidden({ createdBy: "agent" }));
    assert.isFalse(resolveInitialThreadHidden({ createdBy: "agent", hidden: false }));

    assert.deepEqual(initialForkThreadTags({ createdBy: "user" }), {});
    assert.deepEqual(initialForkThreadTags({ createdBy: "user", hidden: true }), {
      tags: [HIDDEN_THREAD_TAG],
    });
    assert.deepEqual(initialForkThreadTags({ createdBy: "agent" }), {
      tags: [HIDDEN_THREAD_TAG],
    });
    assert.deepEqual(initialForkThreadTags({ createdBy: "agent", hidden: false }), {});
  });

  it("classifies legacy thread payloads accurately for one-time migration", () => {
    const base = {
      archivedAt: null,
      deletedAt: null,
      pinnedAt: null,
      snoozedUntil: null,
      settledOverride: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "t1" },
    };

    assert.isFalse(shouldMigrateLegacyThreadPayloadToHidden(base));
    assert.isTrue(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        settledOverride: "settled",
      }),
    );
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        pinnedAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        snoozedUntil: "2026-12-20T00:00:00.000Z",
      }),
    );
    // Already hidden -> skip
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({ ...base, tags: [HIDDEN_THREAD_TAG] }),
    );
    // Subagent, sideChat, workflowStep, archived, deleted -> skip
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        settledOverride: "settled",
        lineage: { ...base.lineage, relationshipToParent: "subagent" },
      }),
    );
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        settledOverride: "settled",
        lineage: { ...base.lineage, sideChat: true },
      }),
    );
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        settledOverride: "settled",
        lineage: { ...base.lineage, workflowStep: true },
      }),
    );
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        settledOverride: "settled",
        archivedAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        settledOverride: "settled",
        deletedAt: "2026-12-01T00:00:00.000Z",
      }),
    );

    // Backfill predicate for already-v1 DBs selects only active unpinned/unsnoozed hidden rows.
    assert.isTrue(
      shouldBackfillMigratedHiddenThreadPayload({
        ...base,
        tags: [HIDDEN_THREAD_TAG],
      }),
    );
    assert.isTrue(
      shouldBackfillMigratedHiddenThreadPayload({
        ...base,
        tags: ["ops", HIDDEN_THREAD_TAG],
        settledOverride: "settled",
      }),
    );
    assert.isFalse(shouldBackfillMigratedHiddenThreadPayload(base));
    assert.isFalse(
      shouldBackfillMigratedHiddenThreadPayload({
        ...base,
        tags: [HIDDEN_THREAD_TAG],
        snoozedUntil: "2026-12-20T00:00:00.000Z",
      }),
    );
    assert.isFalse(
      shouldBackfillMigratedHiddenThreadPayload({
        ...base,
        tags: [HIDDEN_THREAD_TAG],
        pinnedAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    assert.isFalse(
      shouldBackfillMigratedHiddenThreadPayload({
        ...base,
        tags: [HIDDEN_THREAD_TAG],
        archivedAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    assert.isFalse(
      shouldBackfillMigratedHiddenThreadPayload({
        ...base,
        tags: [HIDDEN_THREAD_TAG],
        lineage: { ...base.lineage, relationshipToParent: "subagent" },
      }),
    );
  });

  it("acknowledges thread.tags-updated in ShellStream", () => {
    const shellEvent = toShellApplicationEvent({
      sequence: 42,
      event: {
        type: "thread.tags-updated",
        threadId: ThreadId.make("thread-tag-ack"),
      },
    } as Parameters<typeof toShellApplicationEvent>[0]);
    assert.deepEqual(shellEvent, {
      sequence: 42,
      event: { threadId: ThreadId.make("thread-tag-ack") },
      acknowledgesCommand: true,
    });
  });
});

describe("fork/sidebarHidden orchestrator transitions", () => {
  it.effect(
    "defaults agent threads to t3:hidden, allows opt-out, and keeps t3:hidden sticky across runs",
    () => {
      const story = Story.make({ name: "sidebar-hidden-create-and-sticky" });
      const agentDefault = Thread.ref("agent-default");
      const agentVisible = Thread.ref("agent-visible");
      const userHidden = Thread.ref("user-hidden");

      return story(
        Story.when(createThreadWith(agentDefault, { createdBy: "agent" })),
        Story.projection(agentDefault, (p) => {
          assert.isTrue(isHiddenThread(p.thread));
        }),

        Story.when(createThreadWith(agentVisible, { createdBy: "agent", hidden: false })),
        Story.projection(agentVisible, (p) => {
          assert.isFalse(isHiddenThread(p.thread));
        }),

        Story.when(createThreadWith(userHidden, { createdBy: "user", hidden: true })),
        Story.projection(userHidden, (p) => {
          assert.deepEqual(p.thread.tags, [HIDDEN_THREAD_TAG]);
        }),

        // Dispatching a message and completing a turn keeps t3:hidden intact.
        Story.when(Thread.send(agentDefault, "background work")),
        Story.turnStarts(agentDefault, "background work"),
        Story.emit(Provider.turnCompleted(agentDefault)),
        Story.projection(agentDefault, (p) => {
          assert.isTrue(isHiddenThread(p.thread));
        }),
      );
    },
  );

  it.effect(
    "atomically clears pin/snooze on hide, strips t3:hidden on pin, and clears legacy settled on unhide",
    () => {
      const story = Story.make({ name: "sidebar-hidden-transitions" });
      const t1 = Thread.ref("hidden-transitions");

      return story(
        Story.when(createThreadWith(t1, { createdBy: "user" })),
        Story.when(pinThread(t1, "a0")),
        Story.when(snoozeThread(t1, "2099-01-01T00:00:00.000Z")),
        Story.projection(t1, (p) => {
          assert.isNotNull(p.thread.pinnedAt);
          assert.isNotNull(p.thread.snoozedUntil);
        }),

        // Hiding clears pin and snooze atomically while preserving updatedAt. Only the first of
        // two Hides dates it, so a later tag change cannot dismiss a newer result.
        Story.advance("5 minutes"),
        Story.when(setHiddenTag(t1, true)),
        Story.advance("5 minutes"),
        Story.when(setHiddenTag(t1, true)),
        Story.projection(t1, (p) => {
          assert.isTrue(isHiddenThread(p.thread));
          assert.strictEqual(
            DateTime.toEpochMillis(p.thread.lastHiddenAt!) -
              DateTime.toEpochMillis(p.thread.createdAt),
            5 * 60_000,
          );
          assert.isNull(p.thread.pinnedAt);
          assert.isNull(p.thread.pinOrderKey);
          assert.isNull(p.thread.snoozedUntil);
          assert.isNull(p.thread.snoozedAt);
          assert.strictEqual(
            DateTime.toEpochMillis(p.thread.updatedAt),
            DateTime.toEpochMillis(p.thread.createdAt),
          );
        }),

        // Pinning a hidden thread atomically strips t3:hidden.
        Story.when(pinThread(t1, "a1")),
        Story.projection(t1, (p) => {
          assert.isFalse(isHiddenThread(p.thread));
          assert.isNotNull(p.thread.pinnedAt);
        }),

        // Settling then unhiding clears legacy settledOverride: "settled".
        Story.when(Thread.settle(t1)),
        Story.projection(t1, (p) => {
          assert.strictEqual(p.thread.settledOverride, "settled");
        }),
        Story.when(setHiddenTag(t1, false)),
        Story.projection(t1, (p) => {
          assert.isFalse(isHiddenThread(p.thread));
          assert.strictEqual(p.thread.settledOverride, "active");
          assert.isNull(p.thread.settledAt);
          assert.isNotNull(p.thread.unsettledAt);
        }),
      );
    },
  );

  it.effect("Un-settle unhides a thread, for clients without a Hidden list", () => {
    const story = Story.make({ name: "sidebar-hidden-unsettle" });
    const t1 = Thread.ref("hidden-unsettle");
    const unsettle = makeCustomCommand(t1, "unsettle", (ctx, resolvedId) => ({
      type: "thread.unsettle",
      commandId: ctx.nextCommandId("unsettle"),
      threadId: resolvedId,
      reason: "user",
    }));

    return story(
      Story.when(createThreadWith(t1, { createdBy: "user" })),
      Story.when(setHiddenTag(t1, true)),
      Story.when(unsettle),
      Story.projection(t1, (p) => assert.isFalse(isHiddenThread(p.thread))),

      // Hidden on the web while already un-settled: bringing it back still moves it to the top.
      Story.when(setHiddenTag(t1, true)),
      Story.advance("5 minutes"),
      Story.when(unsettle),
      Story.projection(t1, (p) => {
        assert.isFalse(isHiddenThread(p.thread));
        assert.isTrue(
          DateTime.toEpochMillis(p.thread.unsettledAt!) -
            DateTime.toEpochMillis(p.thread.createdAt) >=
            300_000,
        );
      }),
    );
  });
});

const makeShellMigrationTestLayer = () => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const projectEnrichmentLayer = Layer.effect(
    ProjectEnrichmentService.ProjectEnrichmentService,
    PubSub.unbounded<ProjectEnrichmentService.ProjectEnrichmentChange>().pipe(
      Effect.map((changes) => ({
        peek: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        request: () => Effect.void,
        getAvailable: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        readRepositoryIdentity: () => Effect.succeed(null),
        invalidate: () => Effect.void,
        refreshRepositoryIdentity: () => Effect.void,
        subscribeChanges: PubSub.subscribe(changes),
      })),
    ),
  );
  const projectServiceLayer = Layer.succeed(ProjectService.ProjectService, {
    getShell: () => Effect.succeedNone,
  } as unknown as ProjectService.ProjectService["Service"]);
  const replayLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "sidebar-hidden-migration-shell-resume" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer,
      runEffectWorker: false,
    },
  );
  return Layer.mergeAll(
    databaseLayer,
    replayLayer,
    RuntimeLayer.layerEventInfrastructure.pipe(Layer.provide(databaseLayer)),
    ProjectStore.layer.pipe(Layer.provide(databaseLayer)),
    projectServiceLayer,
    projectEnrichmentLayer,
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
};

const applyResumedShellItems = (
  cached: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  items: ReadonlyArray<OrchestrationV2ShellStreamItem>,
): Map<ThreadId, OrchestrationV2ThreadShell> => {
  const next = new Map(cached);
  for (const item of items) {
    if (item.kind === "snapshot" && item.resolvedRepositoryIdentityRoots === undefined) {
      next.clear();
      for (const thread of item.snapshot.threads) {
        next.set(thread.id, thread);
      }
      continue;
    }
    if (item.kind === "thread.updated" && item.location === "active") {
      next.set(item.thread.id, item.thread);
      continue;
    }
    if (item.kind === "thread.patched" && item.location === "active") {
      const existing = next.get(item.threadId);
      if (existing !== undefined) {
        next.set(item.threadId, { ...existing, ...item.patch });
      }
      continue;
    }
    if (item.kind === "thread.removed" && item.location === "active") {
      next.delete(item.threadId);
    }
  }
  return next;
};

const captureInitialShellCache = Effect.gen(function* () {
  const initialStream = yield* subscribeOrchestrationV2Shell({
    requestCompletionMarker: true,
  });
  const initialItems = yield* initialStream.pipe(
    Stream.takeUntil((item) => item.kind === "synchronized"),
    Stream.runCollect,
  );
  const initialSnapshotItem = initialItems.find((item) => item.kind === "snapshot");
  assert.isDefined(initialSnapshotItem);
  return {
    sequence: initialSnapshotItem.snapshot.snapshotSequence,
    threads: new Map(
      initialSnapshotItem.snapshot.threads.map((thread) => [thread.id, thread] as const),
    ),
  };
});

const resumeShellCache = (cached: {
  readonly sequence: number;
  readonly threads: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
}) =>
  Effect.gen(function* () {
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const httpAnswer = yield* loadShellUnlessResumable({
      events,
      resumeFrom: cached.sequence,
      eventLogId: undefined,
      loadSnapshot: Effect.succeed({ fallbackSnapshot: true as const }),
    });
    const resumedStream = yield* subscribeOrchestrationV2Shell({
      afterSequence: cached.sequence,
      requestCompletionMarker: true,
      acceptShellDeltas: true,
    });
    const resumedItems = yield* resumedStream.pipe(
      Stream.takeUntil((item) => item.kind === "synchronized"),
      Stream.runCollect,
    );
    return {
      httpAnswer,
      resumedItems,
      threads: applyResumedShellItems(cached.threads, resumedItems),
    };
  });

const createTestThread = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  projectId: ProjectId,
  threadId: ThreadId,
  options: { readonly hidden?: boolean } = {},
) =>
  orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`cmd:create:${threadId}`),
    threadId,
    projectId,
    title: threadId,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    ...(options.hidden === undefined ? {} : { hidden: options.hidden }),
  });

describe("fork/sidebarHidden startup migration shell resume", () => {
  it.effect(
    "syncs newly migrated legacy threads to a cached resuming shell client without losing updatedAt or re-hiding unhid threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectId = ProjectId.make("project:migration-resume");
        const settledId = ThreadId.make("thread:legacy-settled");
        const normalId = ThreadId.make("thread:legacy-normal");
        const pinnedId = ThreadId.make("thread:legacy-pinned");
        const snoozedId = ThreadId.make("thread:legacy-snoozed");
        const archivedId = ThreadId.make("thread:legacy-archived");

        yield* createTestThread(orchestrator, projectId, settledId);
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`cmd:settle:${settledId}`),
          threadId: settledId,
        });
        yield* TestClock.adjust("1 minute");
        yield* createTestThread(orchestrator, projectId, normalId);
        yield* createTestThread(orchestrator, projectId, pinnedId);
        yield* orchestrator.dispatch({
          type: "thread.pin",
          commandId: CommandId.make(`cmd:pin:${pinnedId}`),
          threadId: pinnedId,
        });
        yield* createTestThread(orchestrator, projectId, snoozedId);
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`cmd:snooze:${snoozedId}`),
          threadId: snoozedId,
          snoozedUntil: IsoDateTime.make("2099-01-01T00:00:00.000Z"),
        });
        yield* createTestThread(orchestrator, projectId, archivedId);
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`cmd:archive:${archivedId}`),
          threadId: archivedId,
        });

        const cached = yield* captureInitialShellCache;
        const settledUpdatedAtBefore = cached.threads.get(settledId)!.updatedAt;

        // Advance time before startup migration to verify updatedAt is never overwritten.
        yield* TestClock.adjust("10 minutes");
        const result = yield* migrateLegacySidebarHiddenThreads();
        assert.deepEqual(result, {
          mode: "fresh",
          candidateCount: 1,
          migratedCount: 1,
          failedCount: 0,
        });

        const resumed = yield* resumeShellCache(cached);
        assert.deepEqual(resumed.httpAnswer, { resumable: true });
        assert.isTrue(isHiddenThread(resumed.threads.get(settledId)!));
        assert.isFalse(isHiddenThread(resumed.threads.get(normalId)!));
        assert.isFalse(isHiddenThread(resumed.threads.get(pinnedId)!));
        assert.isFalse(isHiddenThread(resumed.threads.get(snoozedId)!));
        assert.strictEqual(
          DateTime.toEpochMillis(resumed.threads.get(settledId)!.updatedAt),
          DateTime.toEpochMillis(settledUpdatedAtBefore),
        );

        // Both v1 and v2 markers are stamped so neither old nor new builds re-migrate.
        const markers = yield* sql<{ readonly name: string }>`
          SELECT name FROM fork_migrations WHERE name LIKE 'sidebar_hidden%' ORDER BY name ASC
        `;
        assert.deepEqual(
          markers.map((row) => row.name),
          [SIDEBAR_HIDDEN_MIGRATION_KEY, SIDEBAR_HIDDEN_SYNC_MIGRATION_KEY],
        );

        // Unhiding a migrated thread and restarting must keep it visible and skip migration.
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make("cmd:unhide:legacy-settled"),
          threadId: settledId,
          tag: HIDDEN_THREAD_TAG,
          tagged: false,
        });
        const secondResult = yield* migrateLegacySidebarHiddenThreads();
        assert.deepEqual(secondResult, {
          mode: "skipped",
          candidateCount: 0,
          migratedCount: 0,
          failedCount: 0,
        });
        const afterRestart = yield* captureInitialShellCache;
        assert.isFalse(isHiddenThread(afterRestart.threads.get(settledId)!));
      }).pipe(Effect.provide(makeShellMigrationTestLayer())),
  );

  it.effect(
    "backfills events for already-v1 DBs without re-hiding unhid threads, unsnoozing snoozed threads, or scrambling updatedAt",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* OrchestrationEventStore.OrchestrationEventStore;
        const projectId = ProjectId.make("project:v1-backfill");
        const stillHiddenId = ThreadId.make("thread:v1-still-hidden");
        const unhidAfterV1Id = ThreadId.make("thread:v1-unhid");
        const snoozedHiddenId = ThreadId.make("thread:v1-snoozed-hidden");
        const normalThreadId = ThreadId.make("thread:v1-normal");

        yield* createTestThread(orchestrator, projectId, stillHiddenId);
        yield* TestClock.adjust("2 minutes");
        yield* createTestThread(orchestrator, projectId, unhidAfterV1Id);
        yield* TestClock.adjust("2 minutes");
        yield* createTestThread(orchestrator, projectId, snoozedHiddenId);
        yield* createTestThread(orchestrator, projectId, normalThreadId);

        // Client caches shell snapshot BEFORE the legacy v1 raw-SQLite migration ran.
        const staleClientCache = yield* captureInitialShellCache;
        const stillHiddenUpdatedAtBefore = staleClientCache.threads.get(stillHiddenId)!.updatedAt;

        // Simulate legacy sidebar_hidden_v1 raw SQLite UPDATE without emitting events.
        yield* sql`
          CREATE TABLE IF NOT EXISTS fork_migrations (
            name TEXT PRIMARY KEY,
            applied_at TEXT NOT NULL
          )
        `;
        for (const id of [stillHiddenId, unhidAfterV1Id, snoozedHiddenId]) {
          yield* sql`
            UPDATE orchestration_v2_projection_threads
            SET payload_json = json_set(payload_json, '$.tags', json(${JSON.stringify([HIDDEN_THREAD_TAG])}))
            WHERE thread_id = ${id}
          `;
        }
        yield* sql`
          INSERT INTO fork_migrations (name, applied_at)
          VALUES (${SIDEBAR_HIDDEN_MIGRATION_KEY}, '2026-12-13T16:49:35.342Z')
        `;

        // User unhid one thread and snoozed another after v1 ran.
        yield* TestClock.adjust("5 minutes");
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make("cmd:user-unhide-after-v1"),
          threadId: unhidAfterV1Id,
          tag: HIDDEN_THREAD_TAG,
          tagged: false,
        });
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make("cmd:user-snooze-after-v1"),
          threadId: snoozedHiddenId,
          snoozedUntil: IsoDateTime.make("2099-01-01T00:00:00.000Z"),
        });

        // Advance time, then run v2 startup backfill.
        yield* TestClock.adjust("10 minutes");
        const backfill = yield* migrateLegacySidebarHiddenThreads();
        assert.deepEqual(backfill, {
          mode: "backfill",
          candidateCount: 1,
          migratedCount: 1,
          failedCount: 0,
        });

        const resumed = yield* resumeShellCache(staleClientCache);
        assert.deepEqual(resumed.httpAnswer, { resumable: true });
        assert.isTrue(isHiddenThread(resumed.threads.get(stillHiddenId)!));
        assert.isFalse(isHiddenThread(resumed.threads.get(unhidAfterV1Id)!));
        assert.isNotNull(resumed.threads.get(snoozedHiddenId)!.snoozedUntil);
        assert.isFalse(isHiddenThread(resumed.threads.get(normalThreadId)!));
        assert.strictEqual(
          DateTime.toEpochMillis(resumed.threads.get(stillHiddenId)!.updatedAt),
          DateTime.toEpochMillis(stillHiddenUpdatedAtBefore),
        );

        // Second boot is a strict no-op and does not advance latestApplicationSequence.
        const seqAfterBackfill = yield* events.latestApplicationSequence;
        const second = yield* migrateLegacySidebarHiddenThreads();
        assert.deepEqual(second, {
          mode: "skipped",
          candidateCount: 0,
          migratedCount: 0,
          failedCount: 0,
        });
        assert.strictEqual(yield* events.latestApplicationSequence, seqAfterBackfill);
      }).pipe(Effect.provide(makeShellMigrationTestLayer())),
  );

  it.effect(
    "deduplicates retries by deterministic commandId if a prior backfill run stopped before recording v2",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectId = ProjectId.make("project:v1-crash-retry");
        const firstId = ThreadId.make("thread:retry-a");
        const secondId = ThreadId.make("thread:retry-b");

        yield* createTestThread(orchestrator, projectId, firstId);
        yield* createTestThread(orchestrator, projectId, secondId);

        yield* sql`
          CREATE TABLE IF NOT EXISTS fork_migrations (
            name TEXT PRIMARY KEY,
            applied_at TEXT NOT NULL
          )
        `;
        for (const id of [firstId, secondId]) {
          yield* sql`
            UPDATE orchestration_v2_projection_threads
            SET payload_json = json_set(payload_json, '$.tags', json(${JSON.stringify([HIDDEN_THREAD_TAG])}))
            WHERE thread_id = ${id}
          `;
        }
        yield* sql`
          INSERT INTO fork_migrations (name, applied_at)
          VALUES (${SIDEBAR_HIDDEN_MIGRATION_KEY}, '2026-12-13T16:49:35.342Z')
        `;

        // Simulate partial prior run that committed thread A before crashing.
        yield* orchestrator.dispatch({
          type: "thread.tag.set",
          commandId: makeLegacySidebarHiddenMigrationCommandId(firstId),
          threadId: firstId,
          tag: HIDDEN_THREAD_TAG,
          tagged: true,
        });

        const result = yield* migrateLegacySidebarHiddenThreads();
        assert.deepEqual(result, {
          mode: "backfill",
          candidateCount: 2,
          migratedCount: 2,
          failedCount: 0,
        });

        // Thread A must have exactly one thread.tags-updated event (no duplicate on retry).
        const tagEvents = yield* sql<{ readonly stream_id: string; readonly count: number }>`
          SELECT stream_id, COUNT(*) AS count
          FROM orchestration_events
          WHERE aggregate_kind = 'thread' AND event_type = 'thread.tags-updated'
          GROUP BY stream_id
          ORDER BY stream_id ASC
        `;
        assert.deepEqual(tagEvents, [
          { stream_id: firstId, count: 1 },
          { stream_id: secondId, count: 1 },
        ]);
      }).pipe(Effect.provide(makeShellMigrationTestLayer())),
  );

  it.effect("syncs >50 migrated threads past ShellChangeLog capacity via event-log replay", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("project:bulk-migration");
      const count = 55;
      const threadIds = Array.from({ length: count }, (_, index) =>
        ThreadId.make(`thread:bulk-${String(index).padStart(2, "0")}`),
      );
      for (const threadId of threadIds) {
        yield* createTestThread(orchestrator, projectId, threadId);
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`cmd:settle:${threadId}`),
          threadId,
        });
      }

      const cached = yield* captureInitialShellCache;
      yield* TestClock.adjust("5 minutes");

      const result = yield* migrateLegacySidebarHiddenThreads();
      assert.deepEqual(result, {
        mode: "fresh",
        candidateCount: count,
        migratedCount: count,
        failedCount: 0,
      });

      const resumed = yield* resumeShellCache(cached);
      assert.deepEqual(resumed.httpAnswer, { resumable: true });
      for (const threadId of threadIds) {
        const after = resumed.threads.get(threadId)!;
        const before = cached.threads.get(threadId)!;
        assert.isTrue(isHiddenThread(after));
        assert.strictEqual(
          DateTime.toEpochMillis(after.updatedAt),
          DateTime.toEpochMillis(before.updatedAt),
        );
      }
    }).pipe(Effect.provide(makeShellMigrationTestLayer())),
  );
});
