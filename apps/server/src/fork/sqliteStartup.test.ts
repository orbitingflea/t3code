import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { SILENT_TRIGGER_MESSAGE_ID_PREFIX } from "@t3tools/contracts/fork/threadSendOptions";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { runForkSqliteStartup, syncMessageSearchTriggers } from "./sqliteStartup.ts";

const makeLayer = () => {
  const databaseLayer = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    databaseLayer,
    ProjectionStore.layer.pipe(Layer.provide(databaseLayer), Layer.provide(NodeCrypto.layerDigest)),
    ThreadSearch.layer.pipe(Layer.provide(databaseLayer)),
  );
};

describe("fork/sqliteStartup", () => {
  it.effect("#446/#452/#447: runForkSqliteStartup drops retired fork tables idempotently", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE fork_display_mode_told (id TEXT PRIMARY KEY)`;
      yield* sql`CREATE TABLE fork_thread_dashboard (id TEXT PRIMARY KEY)`;
      yield* sql`CREATE TABLE fork_idle_wakes (wake_id TEXT PRIMARY KEY)`;
      yield* sql`CREATE TABLE fork_idle_wake_inflight (run_id TEXT PRIMARY KEY)`;

      yield* runForkSqliteStartup();

      const remaining = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema
        WHERE type = 'table'
          AND name IN (
            'fork_display_mode_told',
            'fork_thread_dashboard',
            'fork_idle_wakes',
            'fork_idle_wake_inflight'
          )
      `;
      assert.deepEqual(remaining, []);

      // Second invocation with none of the tables present succeeds cleanly.
      yield* runForkSqliteStartup();
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "runForkSqliteStartup cancels runless pending legacy FYI items and drops fork_fyi_turn_items_idx idempotently",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = "2026-12-01T00:00:00.000Z";
        yield* sql`
          CREATE INDEX fork_fyi_turn_items_idx
          ON orchestration_v2_projection_turn_items(thread_id, ordinal)
          WHERE type = 'user_message' AND json_extract(payload_json, '$.fyi') = 1
        `;
        const insertItem = (
          id: string,
          ordinal: number,
          runId: string | null,
          status: string,
          payload: Record<string, unknown>,
        ) => sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id,
            type, status, ordinal, payload_json, updated_at
          ) VALUES (
            ${id}, 'thread-legacy', ${runId}, NULL, NULL,
            'user_message', ${status}, ${ordinal}, ${JSON.stringify(payload)}, ${now}
          )
        `;
        yield* insertItem("item-fyi-pending-runless", 1, null, "pending", {
          id: "item-fyi-pending-runless",
          type: "user_message",
          status: "pending",
          runId: null,
          fyi: true,
        });
        yield* insertItem("item-fyi-pending-bound", 2, "run-1", "pending", {
          id: "item-fyi-pending-bound",
          type: "user_message",
          status: "pending",
          runId: "run-1",
          fyi: true,
        });
        yield* insertItem("item-fyi-completed", 3, "run-1", "completed", {
          id: "item-fyi-completed",
          type: "user_message",
          status: "completed",
          runId: "run-1",
          fyi: true,
        });
        yield* insertItem("item-normal-pending", 4, "run-1", "pending", {
          id: "item-normal-pending",
          type: "user_message",
          status: "pending",
          runId: "run-1",
        });

        yield* runForkSqliteStartup();

        const indexes = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'fork_fyi_turn_items_idx'
        `;
        assert.deepEqual(indexes, []);

        const rows = yield* sql<{
          readonly turn_item_id: string;
          readonly status: string;
          readonly payload_status: string;
        }>`
          SELECT turn_item_id, status, json_extract(payload_json, '$.status') AS payload_status
          FROM orchestration_v2_projection_turn_items
          ORDER BY ordinal ASC
        `;
        assert.deepEqual(rows, [
          {
            turn_item_id: "item-fyi-pending-runless",
            status: "cancelled",
            payload_status: "cancelled",
          },
          {
            turn_item_id: "item-fyi-pending-bound",
            status: "pending",
            payload_status: "pending",
          },
          {
            turn_item_id: "item-fyi-completed",
            status: "completed",
            payload_status: "completed",
          },
          {
            turn_item_id: "item-normal-pending",
            status: "pending",
            payload_status: "pending",
          },
        ]);

        // Second run with index already dropped is an O(1) no-op.
        yield* runForkSqliteStartup();
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#497: syncMessageSearchTriggers recovers when any search trigger is missing and rolls back atomically on failure",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        for (const triggerName of [
          "orchestration_v2_message_search_insert",
          "orchestration_v2_message_search_update",
          "orchestration_v2_message_search_delete",
        ] as const) {
          yield* sql.unsafe(`DROP TRIGGER ${triggerName}`);
          yield* syncMessageSearchTriggers(sql);

          const triggers = yield* sql<{ readonly name: string; readonly sql: string }>`
            SELECT name, sql FROM sqlite_schema
            WHERE type = 'trigger'
              AND name IN (
                'orchestration_v2_message_search_insert',
                'orchestration_v2_message_search_update',
                'orchestration_v2_message_search_delete'
              )
            ORDER BY name ASC
          `;
          assert.deepEqual(
            triggers.map((t) => t.name),
            [
              "orchestration_v2_message_search_delete",
              "orchestration_v2_message_search_insert",
              "orchestration_v2_message_search_update",
            ],
          );
          const insertTrigger = triggers.find(
            (t) => t.name === "orchestration_v2_message_search_insert",
          );
          const updateTrigger = triggers.find(
            (t) => t.name === "orchestration_v2_message_search_update",
          );
          assert.include(insertTrigger?.sql ?? "", SILENT_TRIGGER_MESSAGE_ID_PREFIX);
          assert.include(updateTrigger?.sql ?? "", SILENT_TRIGGER_MESSAGE_ID_PREFIX);
        }

        // Simulate failure inside transaction after dropping triggers: old trigger SQL must be rolled back verbatim.
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`
          CREATE TRIGGER orchestration_v2_message_search_insert
          AFTER INSERT ON orchestration_v2_projection_messages
          WHEN new.streaming = 0
          BEGIN
            INSERT INTO orchestration_v2_message_search (rowid, text) VALUES (new.rowid, '');
          END
        `;
        const [legacyBefore] = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_schema
          WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
        `;
        assert.isDefined(legacyBefore?.sql);
        const failingSql = new Proxy(sql, {
          apply(target, thisArg, argArray) {
            const rawText = Array.isArray(argArray[0])
              ? (argArray[0] as ReadonlyArray<string>).join("?")
              : "";
            if (rawText.includes("delete-all")) {
              return Effect.fail(
                new SqlError.SqlError({
                  reason: new SqlError.UnknownError({
                    cause: "simulated mid-sync crash",
                    operation: "execute",
                    message: "simulated mid-sync crash",
                  }),
                }),
              );
            }
            return Reflect.apply(target, thisArg, argArray);
          },
        });
        const exit = yield* Effect.exit(syncMessageSearchTriggers(failingSql));
        assert.isTrue(exit._tag === "Failure");

        const afterRollback = yield* sql<{ readonly name: string; readonly sql: string }>`
          SELECT name, sql FROM sqlite_schema
          WHERE type = 'trigger'
            AND name IN (
              'orchestration_v2_message_search_insert',
              'orchestration_v2_message_search_update',
              'orchestration_v2_message_search_delete'
            )
        `;
        assert.equal(afterRollback.length, 3);
        const restoredInsert = afterRollback.find(
          (row) => row.name === "orchestration_v2_message_search_insert",
        );
        assert.equal(restoredInsert?.sql, legacyBefore?.sql);

        // Subsequent recovery run succeeds and upgrades triggers cleanly.
        yield* syncMessageSearchTriggers(sql);
        const [recovered] = yield* sql<{ readonly sql: string }>`
          SELECT sql FROM sqlite_schema
          WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
        `;
        assert.include(recovered?.sql ?? "", SILENT_TRIGGER_MESSAGE_ID_PREFIX);

        // Second invocation when triggers already match canonical SQL must be a strict no-op (no rebuild).
        let rebuildAttempts = 0;
        const trackingSql = new Proxy(sql, {
          apply(target, thisArg, argArray) {
            const rawText = Array.isArray(argArray[0])
              ? (argArray[0] as ReadonlyArray<string>).join("?")
              : "";
            if (rawText.includes("DROP TRIGGER") || rawText.includes("delete-all")) {
              rebuildAttempts += 1;
            }
            return Reflect.apply(target, thisArg, argArray);
          },
        });
        yield* syncMessageSearchTriggers(trackingSql);
        assert.equal(rebuildAttempts, 0);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("#497: syncMessageSearchTriggers is a no-op when FTS table does not exist", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_insert`;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_update`;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_delete`;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_exclude`;
      yield* sql`DROP TRIGGER IF EXISTS orchestration_v2_message_search_thread_include`;
      yield* sql`DROP TABLE IF EXISTS orchestration_v2_message_search`;

      yield* syncMessageSearchTriggers(sql);

      const triggers = yield* sql`
          SELECT name FROM sqlite_schema
          WHERE type = 'trigger' AND name LIKE 'orchestration_v2_message_search_%'
        `;
      assert.deepEqual(triggers, []);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "#567: syncMessageSearchTriggers rebuilds FTS5 on trigger drift, purging hidden rows and refilling missing visible rows",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = "2026-12-04T00:00:00.000Z";
        const threadId = "thread:fts-rebuild";
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${threadId}, 'project:fts-rebuild', 'Rebuild', 'codex', 'full-access', 'default',
            NULL, ${now}, ${now}, NULL, NULL, '{}'
          )
        `;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
        yield* sql`
          CREATE TRIGGER orchestration_v2_message_search_insert
          AFTER INSERT ON orchestration_v2_projection_messages
          WHEN new.streaming = 0
          BEGIN
            INSERT INTO orchestration_v2_message_search (rowid, text)
            SELECT new.rowid, json_extract(new.payload_json, '$.text')
            WHERE new.message_id = '${sql.literal(SILENT_TRIGGER_MESSAGE_ID_PREFIX)}hidden-1';
          END
        `;
        const insertMsg = (
          id: string,
          role: "user" | "assistant",
          text: string,
          extra: Record<string, unknown> = {},
        ) => sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, NULL, NULL, ${role}, 0, ${now}, ${now},
            ${JSON.stringify({
              id,
              threadId,
              runId: null,
              nodeId: null,
              role,
              text,
              attachments: [],
              streaming: false,
              createdBy: role === "user" ? "user" : "agent",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
              ...extra,
            })}
          )
        `;
        yield* insertMsg(
          `${SILENT_TRIGGER_MESSAGE_ID_PREFIX}hidden-1`,
          "user",
          "HIDDEN_SILENT_LEAK_TOKEN",
        );
        yield* insertMsg("msg:visible-1", "assistant", "VISIBLE_REFILL_TOKEN");

        const beforeHidden = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH '"HIDDEN_SILENT_LEAK_TOKEN"'
        `;
        const beforeVisible = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH '"VISIBLE_REFILL_TOKEN"'
        `;
        assert.equal(beforeHidden.length, 1);
        assert.equal(beforeVisible.length, 0);

        yield* syncMessageSearchTriggers(sql);

        const afterHidden = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH '"HIDDEN_SILENT_LEAK_TOKEN"'
        `;
        const afterVisible = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH '"VISIBLE_REFILL_TOKEN"'
        `;
        assert.equal(afterHidden.length, 0);
        assert.equal(afterVisible.length, 1);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("detects trigger drift inside quoted SQL string literals", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const [live] = yield* sql<{ readonly sql: string }>`
        SELECT sql FROM sqlite_schema
        WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
      `;
      assert.isDefined(live);
      const needle = `'${SILENT_TRIGGER_MESSAGE_ID_PREFIX}*'`;
      const mutated = `'${SILENT_TRIGGER_MESSAGE_ID_PREFIX}  *'`;
      const driftedSql = live!.sql.replace(needle, mutated);
      assert.notEqual(driftedSql, live!.sql);
      yield* sql`DROP TRIGGER orchestration_v2_message_search_insert`;
      yield* sql.unsafe(driftedSql);

      yield* syncMessageSearchTriggers(sql);
      const [repaired] = yield* sql<{ readonly sql: string }>`
        SELECT sql FROM sqlite_schema
        WHERE type = 'trigger' AND name = 'orchestration_v2_message_search_insert'
      `;
      assert.include(repaired!.sql, needle);
      assert.notInclude(repaired!.sql, mutated);

      // CJK search trigger drift is also detected and repaired.
      yield* sql`DROP TRIGGER orchestration_v2_message_cjk_search_insert`;
      yield* syncMessageSearchTriggers(sql);
      const [repairedCjk] = yield* sql<{ readonly sql: string }>`
        SELECT sql FROM sqlite_schema
        WHERE type = 'trigger' AND name = 'orchestration_v2_message_cjk_search_insert'
      `;
      assert.include(repairedCjk?.sql ?? "", SILENT_TRIGGER_MESSAGE_ID_PREFIX);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "runForkSqliteStartup creates sealed-worker ledger and partial indexes idempotently",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runForkSqliteStartup();

        const [table] = yield* sql<{ readonly sql: string }>`
        SELECT sql FROM sqlite_schema
        WHERE type = 'table' AND name = 'fork_pruned_worker_threads'
      `;
        assert.isDefined(table);
        assert.include(table!.sql.toUpperCase(), "WITHOUT ROWID");

        const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema
        WHERE type = 'index'
          AND name IN (
            'fork_threads_parent_idx',
            'fork_threads_fork_source_idx',
            'idx_fork_scheduled_tasks_thread',
            'idx_fork_scheduled_tasks_pending_outcome'
          )
        ORDER BY name ASC
      `;
        assert.deepEqual(
          indexes.map((row) => row.name),
          [
            "fork_threads_fork_source_idx",
            "fork_threads_parent_idx",
            "idx_fork_scheduled_tasks_pending_outcome",
            "idx_fork_scheduled_tasks_thread",
          ],
        );

        // Idempotent second invocation succeeds cleanly.
        yield* runForkSqliteStartup();
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("backfills inline_work_output for existing spoken replies once on startup", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ts = "2026-12-24T12:00:00.000Z";
      yield* sql`DELETE FROM fork_migrations WHERE name = 'spoken_inline_work_output_v1'`;
      yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            'thread:spoken-backfill', 'project:spoken-backfill', 'Spoken', 'codex', 'full-access',
            'default', NULL, ${ts}, ${ts}, NULL, NULL, '{}'
          )
        `;
      const insertTool = (id: string, ordinal: number, payload: Record<string, unknown>) => sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id,
            type, status, ordinal, inline_work_output, payload_json, updated_at
          ) VALUES (
            ${id}, 'thread:spoken-backfill', NULL, NULL, NULL,
            'dynamic_tool', 'completed', ${ordinal}, 0, ${JSON.stringify(payload)}, ${ts}
          )
        `;
      yield* insertTool("item:spoken-output", 1, {
        id: "item:spoken-output",
        type: "dynamic_tool",
        toolName: "custom_tool",
        output: { spokenMessage: { status: "completed" } },
      });
      yield* insertTool("item:voice-speak", 2, {
        id: "item:voice-speak",
        type: "dynamic_tool",
        toolName: "mcp__t3__voice_speak",
        output: {},
      });
      yield* insertTool("item:normal-tool", 3, {
        id: "item:normal-tool",
        type: "dynamic_tool",
        toolName: "read_file",
        output: { ok: true },
      });

      yield* runForkSqliteStartup();

      const rows = yield* sql<{
        readonly turn_item_id: string;
        readonly inline_work_output: number;
      }>`
          SELECT turn_item_id, inline_work_output
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = 'thread:spoken-backfill'
          ORDER BY ordinal ASC
        `;
      assert.deepEqual(rows, [
        { turn_item_id: "item:spoken-output", inline_work_output: 1 },
        { turn_item_id: "item:voice-speak", inline_work_output: 1 },
        { turn_item_id: "item:normal-tool", inline_work_output: 0 },
      ]);

      // Second run skips backfill because the marker is recorded.
      let updateCount = 0;
      const trackingSql = new Proxy(sql, {
        apply(target, thisArg, argArray) {
          const rawText = Array.isArray(argArray[0])
            ? (argArray[0] as ReadonlyArray<string>).join("?")
            : "";
          if (rawText.includes("SET inline_work_output = 1")) {
            updateCount += 1;
          }
          return Reflect.apply(target, thisArg, argArray);
        },
      });
      yield* runForkSqliteStartup().pipe(Effect.provideService(SqlClient.SqlClient, trackingSql));
      assert.equal(updateCount, 0);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("indexes attachment-only placeholder voice messages once transcription completes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadSearch = yield* ThreadSearch.ThreadSearch;
      const now = DateTime.makeUnsafe("2026-12-24T12:00:00.000Z");
      const threadId = ThreadId.make("thread:voice-search");
      const projectId = ProjectId.make("project:voice-search");
      const messageId = MessageId.make("msg:voice-search-1");
      const instanceId = ProviderInstanceId.make("codex");
      const nowIso = DateTime.formatIso(now);

      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json, scripts_json,
          created_at, updated_at, deleted_at
        ) VALUES (
          ${projectId}, 'Voice search project', '/tmp/voice-search', NULL, '[]',
          ${nowIso}, ${nowIso}, NULL
        )
      `;

      yield* store.apply({
        id: EventId.make("evt:voice-search-thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Voice search thread",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });

      const baseMessage = {
        id: messageId,
        threadId,
        runId: null,
        nodeId: null,
        role: "user" as const,
        text: ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        attachments: [
          {
            type: "file" as const,
            id: "att-voice-1",
            name: "voice-1.wav",
            mimeType: "audio/wav",
            sizeBytes: 128,
          },
        ],
        streaming: false,
        createdBy: "user" as const,
        creationSource: "web" as const,
        createdAt: now,
        updatedAt: now,
      };

      const bootstrapToken = "conversation";
      assert.include(ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.toLowerCase(), bootstrapToken);
      const bootstrapMatch = `"${bootstrapToken}"`;

      // Pending voice message with placeholder text stays excluded from FTS5.
      yield* store.apply({
        id: EventId.make("evt:voice-search-pending"),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...baseMessage,
          voiceTranscripts: {
            "att-voice-1": { status: "pending", updatedAt: "2026-12-24T12:00:00.000Z" },
          },
        },
      });
      const pendingRows = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search
        `;
      assert.equal(pendingRows.length, 0);
      const pendingBootstrapSearch = yield* threadSearch.search({
        query: bootstrapToken,
        limit: 10,
      });
      assert.isFalse(pendingBootstrapSearch.matches.some((match) => match.threadId === threadId));

      // Once transcription completes, both FTS5 and thread search find the transcript.
      yield* store.apply({
        id: EventId.make("evt:voice-search-completed"),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...baseMessage,
          voiceTranscripts: {
            "att-voice-1": {
              status: "completed",
              transcript: "deploy 部署 orbital telemetry",
              updatedAt: "2026-12-24T12:00:05.000Z",
            },
          },
        },
      });
      const completedHits = yield* sql`
          SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH '"orbital"'
        `;
      assert.equal(completedHits.length, 1);

      const ftsSearch = yield* threadSearch.search({
        query: "orbital",
        limit: 10,
      });
      assert.isTrue(ftsSearch.matches.some((match) => match.threadId === threadId));

      const cjkSearch = yield* threadSearch.search({
        query: "部署",
        limit: 10,
      });
      assert.isTrue(cjkSearch.matches.some((match) => match.threadId === threadId));

      // A cleared search_text (for example after an upstream search_text refresh migration)
      // must never fall back to indexing the literal bootstrap prompt, and startup restores
      // search_text + cjk_bigrams so FTS5, CJK, and scan search find the transcript again.
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET search_text = NULL, cjk_bigrams = NULL
        WHERE message_id = ${messageId}
      `;
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        SELECT MAX(migration_id) + 1, 'RefreshMessageSearchText' FROM effect_sql_migrations
      `;
      const wipedBootstrapHits = yield* sql`
        SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH ${bootstrapMatch}
      `;
      assert.equal(wipedBootstrapHits.length, 0);
      const wipedBootstrapSearch = yield* threadSearch.search({
        query: bootstrapToken,
        limit: 10,
      });
      assert.isFalse(wipedBootstrapSearch.matches.some((match) => match.threadId === threadId));

      yield* runForkSqliteStartup();

      const restoredFtsSearch = yield* threadSearch.search({
        query: "orbital",
        limit: 10,
      });
      assert.isTrue(restoredFtsSearch.matches.some((match) => match.threadId === threadId));

      const restoredCjkSearch = yield* threadSearch.search({
        query: "部署",
        limit: 10,
      });
      assert.isTrue(restoredCjkSearch.matches.some((match) => match.threadId === threadId));

      const restoredBootstrapHits = yield* sql`
        SELECT rowid FROM orchestration_v2_message_search WHERE text MATCH ${bootstrapMatch}
      `;
      assert.equal(restoredBootstrapHits.length, 0);

      // Scan fallback (without FTS5) also finds the transcribed placeholder message.
      yield* sql`DROP TABLE orchestration_v2_message_search`;
      const scanSearch = yield* threadSearch.search({
        query: "telemetry",
        limit: 10,
      });
      assert.isTrue(scanSearch.matches.some((match) => match.threadId === threadId));
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "creates voice transcript partial index that tolerates malformed payloads and serves startup recovery",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const ts = "2026-12-25T00:00:00.000Z";
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            'thread:voice-idx', 'project:voice-idx', 'Voice idx', 'codex', 'full-access',
            'default', NULL, ${ts}, ${ts}, NULL, NULL, '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES
            ('msg:voice-malformed', 'thread:voice-idx', NULL, NULL, 'user', 1, ${ts}, ${ts}, '{broken'),
            ('msg:voice-pending', 'thread:voice-idx', NULL, NULL, 'user', 1, ${ts}, ${ts},
              '{"voiceTranscripts":{"att-1":{"status":"pending"}}}')
        `;
        yield* runForkSqliteStartup();

        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT DISTINCT m.thread_id
          FROM orchestration_v2_projection_messages m
          JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
          WHERE t.deleted_at IS NULL
            AND m.role = 'user'
            AND json_valid(m.payload_json)
            AND json_type(m.payload_json, '$.voiceTranscripts') = 'object'
            AND EXISTS (
              SELECT 1
              FROM json_each(m.payload_json, '$.voiceTranscripts')
              WHERE json_extract(value, '$.status') = 'pending'
            )
        `;
        assert.include(
          plan.map((row) => row.detail).join("\n"),
          "fork_projection_messages_voice_transcripts_idx",
        );

        const rows = yield* sql<{ readonly thread_id: string }>`
          SELECT DISTINCT m.thread_id
          FROM orchestration_v2_projection_messages m
          JOIN orchestration_v2_projection_threads t ON t.thread_id = m.thread_id
          WHERE t.deleted_at IS NULL
            AND m.role = 'user'
            AND json_valid(m.payload_json)
            AND json_type(m.payload_json, '$.voiceTranscripts') = 'object'
            AND EXISTS (
              SELECT 1
              FROM json_each(m.payload_json, '$.voiceTranscripts')
              WHERE json_extract(value, '$.status') = 'pending'
            )
        `;
        assert.deepEqual(rows, [{ thread_id: "thread:voice-idx" }]);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("serves normalized native session ID lookups from an index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ts = "2026-12-30T00:00:00.000Z";
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES
          ('pt:match', 'thread:match', 'codex', 'idle', ${ts},
            '{"nativeThreadRef":{"nativeId":" Native-A "}}'),
          ('pt:other', 'thread:other', 'codex', 'idle', ${ts},
            '{"nativeThreadRef":{"nativeId":"native-b"}}'),
          ('pt:malformed', 'thread:malformed', 'codex', 'idle', ${ts}, '{broken')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_thread_id, status, payload_json
        ) VALUES
          ('attempt:match', 'thread:match', 'run:1', 1, 'node:1', 'codex', 'pt:match', 'completed',
            '{"nativeThreadId":" Native-A "}'),
          ('attempt:other', 'thread:other', 'run:2', 1, 'node:2', 'codex', 'pt:other', 'completed',
            '{"nativeThreadId":"native-b"}'),
          ('attempt:malformed', 'thread:malformed', 'run:3', 1, 'node:3', 'codex', 'pt:malformed',
            'completed', '{broken')
      `;
      yield* runForkSqliteStartup();

      for (const [table, path, index] of [
        [
          "orchestration_v2_projection_provider_threads",
          "$.nativeThreadRef.nativeId",
          "fork_projection_provider_threads_normalized_native_id_idx",
        ],
        [
          "orchestration_v2_projection_run_attempts",
          "$.nativeThreadId",
          "fork_projection_run_attempts_normalized_native_id_idx",
        ],
      ] as const) {
        const query = `
          SELECT source.thread_id FROM ${table} source
          WHERE lower(trim(CASE WHEN json_valid(source.payload_json)
            THEN json_extract(source.payload_json, '${path}') END))
            IN (SELECT value FROM json_each(?))
        `;
        const params = ['["native-a"]'];
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${query}`,
          params,
        );
        assert.include(plan.map((row) => row.detail).join("\n"), `USING INDEX ${index}`);
        assert.deepEqual(yield* sql.unsafe(query, params), [{ thread_id: "thread:match" }]);
      }
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("answers latest thread activity lookups without reading payload rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const [view, column] of [
        ["turn_items", "updated_at"],
        ["messages", "updated_at"],
        ["provider_turns", "started_at"],
        ["provider_turns", "completed_at"],
        ["runs", "requested_at"],
        ["runs", "completed_at"],
      ] as const) {
        const table = `orchestration_v2_projection_${view}`;
        for (const query of [
          `SELECT MAX(${column}) FROM ${table} WHERE thread_id = 'thread:1'`,
          `SELECT thread_id, MAX(${column}) FROM ${table} GROUP BY thread_id`,
        ]) {
          const plan = yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${query}`,
          );
          assert.include(plan.map((row) => row.detail).join("\n"), "USING COVERING INDEX", query);
        }
      }
    }).pipe(Effect.provide(makeLayer())),
  );
});
