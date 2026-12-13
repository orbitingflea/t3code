import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CHAT_THREAD_TAG,
  CommandId,
  HIDDEN_THREAD_TAG,
  IsoDateTime,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  isHiddenThread,
  type OrchestrationV2Command,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import { toShellApplicationEvent } from "../../orchestration-v2/ShellStream.ts";
import { Provider, Story, Thread } from "../../orchestration-v2/story/Story.ts";
import type { CommandBuilder } from "../../orchestration-v2/story/ThreadCommands.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import { subscribeOrchestrationV2Shell } from "../../ws.ts";
import { runForkSqliteStartup } from "../sqliteStartup.ts";
import {
  SIDEBAR_HIDDEN_MIGRATION_KEY,
  initialForkThreadTags,
  migrateLegacySidebarHiddenThreads,
  resolveInitialThreadHidden,
  shouldMigrateLegacyThreadPayloadToHidden,
} from "./SidebarHidden.ts";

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
    readonly chat?: boolean;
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
    ...(options.chat === undefined ? {} : { chat: options.chat }),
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
    assert.deepEqual(initialForkThreadTags({ createdBy: "user", chat: true }), {
      tags: [CHAT_THREAD_TAG],
    });
    assert.deepEqual(initialForkThreadTags({ createdBy: "agent" }), {
      tags: [HIDDEN_THREAD_TAG],
    });
    assert.deepEqual(initialForkThreadTags({ createdBy: "agent", chat: true }), {
      tags: [CHAT_THREAD_TAG, HIDDEN_THREAD_TAG],
    });
    assert.deepEqual(initialForkThreadTags({ createdBy: "agent", chat: true, hidden: false }), {
      tags: [CHAT_THREAD_TAG],
    });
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

    // Legacy Workers (unpinned, unsnoozed non-Chat top-level) -> migrate
    assert.isTrue(shouldMigrateLegacyThreadPayloadToHidden(base));
    // Legacy Settled Chat -> migrate
    assert.isTrue(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        tags: [CHAT_THREAD_TAG],
        settledOverride: "settled",
      }),
    );
    // Active Chat -> keep in Normal
    assert.isFalse(shouldMigrateLegacyThreadPayloadToHidden({ ...base, tags: [CHAT_THREAD_TAG] }));
    // Pinned Classic -> keep in Pinned
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        pinnedAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    // Snoozed Classic -> keep in Snoozed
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
        lineage: { ...base.lineage, relationshipToParent: "subagent" },
      }),
    );
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        lineage: { ...base.lineage, sideChat: true },
      }),
    );
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        lineage: { ...base.lineage, workflowStep: true },
      }),
    );
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        archivedAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    assert.isFalse(
      shouldMigrateLegacyThreadPayloadToHidden({
        ...base,
        deletedAt: "2026-12-01T00:00:00.000Z",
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

        Story.when(createThreadWith(userHidden, { createdBy: "user", chat: true, hidden: true })),
        Story.projection(userHidden, (p) => {
          assert.deepEqual(p.thread.tags, [CHAT_THREAD_TAG, HIDDEN_THREAD_TAG]);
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

        // Hiding clears pin and snooze atomically while preserving updatedAt.
        Story.advance("5 minutes"),
        Story.when(setHiddenTag(t1, true)),
        Story.projection(t1, (p) => {
          assert.isTrue(isHiddenThread(p.thread));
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
});

const makeSqliteLayer = () => {
  const databaseLayer = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    databaseLayer,
    ProjectionStore.layer.pipe(Layer.provide(databaseLayer), Layer.provide(NodeCrypto.layerDigest)),
  );
};

describe("fork/sidebarHidden sqlite startup migration", () => {
  it.effect(
    "migrates legacy Workers and Settled threads once and stays idempotent after unhide",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.formatIso(yield* DateTime.now);
        // Reset the migration marker that layerMemory stamped on empty DB boot.
        yield* sql`DELETE FROM fork_migrations WHERE name = ${SIDEBAR_HIDDEN_MIGRATION_KEY}`;

        const insertThread = (
          id: string,
          payloadOverrides: Record<string, unknown> = {},
          columns: { readonly archivedAt?: string | null; readonly deletedAt?: string | null } = {},
        ) => {
          const payload = {
            id,
            projectId: "proj-1",
            title: id,
            providerInstanceId: "codex",
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: columns.archivedAt ?? null,
            settledOverride: null,
            settledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            pinnedAt: null,
            lastVisitedAt: null,
            deletedAt: columns.deletedAt ?? null,
            ...payloadOverrides,
          };
          return sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, provider_instance_id,
            runtime_mode, interaction_mode, active_provider_thread_id,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${id}, 'proj-1', ${id}, 'codex', 'codex',
            'full-access', 'default', NULL,
            ${now}, ${now}, ${columns.archivedAt ?? null}, ${columns.deletedAt ?? null},
            ${JSON.stringify(payload)}
          )
        `;
        };

        yield* insertThread("classic-worker");
        yield* insertThread("chat-normal", { tags: [CHAT_THREAD_TAG] });
        yield* insertThread("chat-settled", {
          tags: [CHAT_THREAD_TAG],
          settledOverride: "settled",
          settledAt: now,
        });
        yield* insertThread("classic-pinned", { pinnedAt: now });
        yield* insertThread("classic-archived", {}, { archivedAt: now });
        yield* insertThread("subagent-child", {
          lineage: {
            parentThreadId: "classic-worker",
            relationshipToParent: "subagent",
            rootThreadId: "classic-worker",
          },
        });

        yield* migrateLegacySidebarHiddenThreads(sql);

        const readTags = (id: string) =>
          sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${id}
        `.pipe(
            Effect.map((rows) => {
              const parsed = JSON.parse(rows[0]!.payload_json) as { tags?: ReadonlyArray<string> };
              return parsed.tags ?? [];
            }),
          );

        assert.deepEqual(yield* readTags("classic-worker"), [HIDDEN_THREAD_TAG]);
        assert.deepEqual(yield* readTags("chat-normal"), [CHAT_THREAD_TAG]);
        assert.deepEqual(yield* readTags("chat-settled"), [CHAT_THREAD_TAG, HIDDEN_THREAD_TAG]);
        assert.deepEqual(yield* readTags("classic-pinned"), []);
        assert.deepEqual(yield* readTags("classic-archived"), []);
        assert.deepEqual(yield* readTags("subagent-child"), []);

        // Simulate user unhiding classic-worker, then restarting the server.
        yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.tags', json('[]'))
        WHERE thread_id = 'classic-worker'
      `;
        yield* runForkSqliteStartup();

        // Must NOT re-hide classic-worker after the one-time migration already ran.
        assert.deepEqual(yield* readTags("classic-worker"), []);
      }).pipe(Effect.provide(makeSqliteLayer())),
  );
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
    getShell: () => Effect.succeed(Option.none()),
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

describe("fork/sidebarHidden startup migration shell resume", () => {
  it.effect(
    "syncs newly migrated legacy threads to a cached resuming shell client without losing updatedAt",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectId = ProjectId.make("project:migration-resume");
        const modelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        };
        const classicId = ThreadId.make("thread:legacy-classic");
        const chatSettledId = ThreadId.make("thread:legacy-chat-settled");
        const chatNormalId = ThreadId.make("thread:legacy-chat-normal");

        const createLegacyThread = (
          threadId: ThreadId,
          options: { readonly chat?: boolean } = {},
        ) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd:create:${threadId}`),
            threadId,
            projectId,
            title: threadId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
            ...(options.chat ? { chat: true } : {}),
          });

        yield* createLegacyThread(classicId);
        yield* createLegacyThread(chatSettledId, { chat: true });
        yield* createLegacyThread(chatNormalId, { chat: true });
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`cmd:settle:${chatSettledId}`),
          threadId: chatSettledId,
        });

        const initialStream = yield* subscribeOrchestrationV2Shell({
          requestCompletionMarker: true,
        });
        const initialItems = yield* initialStream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.runCollect,
        );
        const initialSnapshotItem = initialItems.find((item) => item.kind === "snapshot");
        assert.isDefined(initialSnapshotItem);
        const cachedSequence = initialSnapshotItem.snapshot.snapshotSequence;
        const cachedThreads = new Map(
          initialSnapshotItem.snapshot.threads.map((thread) => [thread.id, thread] as const),
        );
        const classicUpdatedAtBefore = cachedThreads.get(classicId)!.updatedAt;
        const chatSettledUpdatedAtBefore = cachedThreads.get(chatSettledId)!.updatedAt;

        // Reset empty-DB marker and run startup migration.
        yield* sql`DELETE FROM fork_migrations WHERE name = ${SIDEBAR_HIDDEN_MIGRATION_KEY}`;
        yield* runForkSqliteStartup();

        const resumedStream = yield* subscribeOrchestrationV2Shell({
          afterSequence: cachedSequence,
          requestCompletionMarker: true,
          acceptShellDeltas: true,
        });
        const resumedItems = yield* resumedStream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.runCollect,
        );
        const afterResume = applyResumedShellItems(cachedThreads, resumedItems);

        assert.isTrue(isHiddenThread(afterResume.get(classicId)!));
        assert.isTrue(isHiddenThread(afterResume.get(chatSettledId)!));
        assert.isFalse(isHiddenThread(afterResume.get(chatNormalId)!));
        assert.strictEqual(
          DateTime.toEpochMillis(afterResume.get(classicId)!.updatedAt),
          DateTime.toEpochMillis(classicUpdatedAtBefore),
        );
        assert.strictEqual(
          DateTime.toEpochMillis(afterResume.get(chatSettledId)!.updatedAt),
          DateTime.toEpochMillis(chatSettledUpdatedAtBefore),
        );
      }).pipe(Effect.provide(makeShellMigrationTestLayer())),
  );
});
