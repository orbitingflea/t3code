import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { watchAntigravityPromptOutcome } from "../../provider/acp/AntigravityTurnOutcome.ts";
import { profileAntigravityRuntimeState } from "../antigravityCliRuntime/antigravityCliRuntime.ts";
import { readAntigravityPromptHistoryEpoch } from "./antigravityPromptHistoryEpoch.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;
const CHECKPOINT = 23;
const DONE = 3;
const RUNNING = 2;
const CLEARED = 5;

describe("readAntigravityPromptHistoryEpoch", () => {
  it.effect(
    "maps missing paths, empty logs, cli runtimeState, symlinks, schema errors, and NULL payloads",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped();
        const missingRoot = path.join(tmp, "does-not-exist");
        const sessionId = "session-1";

        // Missing root, appFolder, conversations, and db file all map to missing.
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(
            profileAntigravityRuntimeState(missingRoot),
            sessionId,
          ),
          { kind: "missing" },
        );
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(profileAntigravityRuntimeState(tmp), sessionId),
          { kind: "missing" },
        );
        const cliState = { root: tmp, appFolder: "antigravity-cli" } as const;
        const cliConversations = path.join(tmp, "antigravity-cli", "conversations");
        yield* fs.makeDirectory(cliConversations, { recursive: true });
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, sessionId), {
          kind: "missing",
        });

        // Invalid session id is unreadable.
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, "../escape"), {
          kind: "unreadable",
        });

        // Empty steps table returns empty.
        const dbPath = path.join(cliConversations, `${sessionId}.db`);
        const createDb = (sql: string) => {
          const db = new NodeSqlite.DatabaseSync(dbPath);
          try {
            db.exec("PRAGMA journal_mode = WAL");
            db.exec(sql);
          } finally {
            db.close();
          }
        };
        createDb(
          "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
        );
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, sessionId), {
          kind: "empty",
        });

        // Symlinked db returns unreadable.
        const peerPath = path.join(cliConversations, "peer.db");
        yield* fs.symlink(dbPath, peerPath);
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, "peer"), {
          kind: "unreadable",
        });

        // Missing status, step_payload, or steps table returns unreadable even without a verify mode.
        const badSchemaPath = path.join(cliConversations, "bad-schema.db");
        const badDb = new NodeSqlite.DatabaseSync(badSchemaPath);
        try {
          badDb.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
        } finally {
          badDb.close();
        }
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, "bad-schema"), {
          kind: "unreadable",
        });

        const missingPayloadPath = path.join(cliConversations, "missing-payload.db");
        const missingPayloadDb = new NodeSqlite.DatabaseSync(missingPayloadPath);
        try {
          missingPayloadDb.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)",
          );
        } finally {
          missingPayloadDb.close();
        }
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, "missing-payload"), {
          kind: "unreadable",
        });

        // NULL step_payload is skipped without mode, and fails closed as unreadable in verify modes.
        const nullDb = new NodeSqlite.DatabaseSync(dbPath);
        try {
          nullDb
            .prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)")
            .run(0, USER_INPUT, DONE, null);
          nullDb
            .prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)")
            .run(1, PLANNER_RESPONSE, DONE, Buffer.from("reply"));
        } finally {
          nullDb.close();
        }
        const noMode = yield* readAntigravityPromptHistoryEpoch(cliState, sessionId);
        assert.equal(noMode.kind, "present");
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(cliState, sessionId, {
            kind: "verifyCursor",
            stepCursor: 0,
            historyDigest: "anything",
          }),
          { kind: "unreadable" },
        );
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(cliState, sessionId, {
            kind: "verifyPrompt",
            beforeTipIdx: -1,
            requiredTexts: ["hello"],
          }),
          { kind: "unreadable" },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verifies 0-indexed prompts, KMP matching, leading wake replies, compactions (23 or status 5, never type 5), and prefix digests",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const state = profileAntigravityRuntimeState(profileDirectory);
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const sessionId = "session-kmp";
        const dbPath = path.join(conversations, `${sessionId}.db`);

        const withDb = <A>(fn: (db: NodeSqlite.DatabaseSync) => A): A => {
          const db = new NodeSqlite.DatabaseSync(dbPath);
          try {
            db.exec("PRAGMA journal_mode = WAL");
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
            );
            return fn(db);
          } finally {
            db.close();
          }
        };
        const insertStep = (idx: number, type: number, status: number, payload: Buffer | string) =>
          withDb((db) => {
            db.prepare(
              "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
            ).run(idx, type, status, typeof payload === "string" ? Buffer.from(payload) : payload);
          });

        // 0-indexed Turn 1 with protobuf-wrapped KMP pattern and a non-compaction step_type = 5.
        const turn1Payload = Buffer.concat([
          Buffer.from([0x0a, 0xff]),
          Buffer.from("block-a: aaaaaaab"),
          Buffer.from([0x12, 0x04]),
          Buffer.from("block-b: instructions"),
        ]);
        insertStep(0, USER_INPUT, DONE, turn1Payload);
        insertStep(1, 5, DONE, "step_type 5 is not a compaction");
        insertStep(2, PLANNER_RESPONSE, DONE, "answer 1");

        const snap1 = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyPrompt",
          beforeTipIdx: -1,
          requiredTexts: ["aaaaaab", "block-b: instructions"],
        });
        assert.equal(snap1.kind, "present");
        if (snap1.kind !== "present") return;
        assert.equal(snap1.compacted, false);
        assert.equal(snap1.tipIdx, 2);
        assert.isDefined(snap1.verifiedPrompt);
        assert.equal(snap1.verifiedPrompt?.stepCursor, 0);

        // Missing required text fails verifyPrompt.
        const badText = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyPrompt",
          beforeTipIdx: -1,
          requiredTexts: ["aaaaaab", "missing-block"],
        });
        assert.equal(badText.kind, "present");
        if (badText.kind === "present") assert.isUndefined(badText.verifiedPrompt);

        // verifyCursor passes even after an extra clean continuation PLANNER_RESPONSE (15 DONE).
        insertStep(3, PLANNER_RESPONSE, DONE, "clean continuation wake");
        const cursorOk = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyCursor",
          stepCursor: snap1.verifiedPrompt!.stepCursor,
          historyDigest: snap1.verifiedPrompt!.historyDigest,
        });
        assert.equal(cursorOk.kind, "present");
        if (cursorOk.kind !== "present") return;
        assert.equal(cursorOk.epoch, snap1.epoch);
        assert.equal(cursorOk.cursorStillValid, true);

        // Turn 2 with a leading wake 15 (DONE) between beforeTipIdx (3) and ui (5), followed by 15 (DONE).
        insertStep(4, PLANNER_RESPONSE, DONE, "leading wake before dispatch");
        insertStep(5, USER_INPUT, DONE, "turn 2 text");
        insertStep(6, PLANNER_RESPONSE, DONE, "answer 2");
        const snap2 = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyPrompt",
          beforeTipIdx: 3,
          requiredTexts: ["turn 2 text"],
          expectedPrefixDigest: snap1.verifiedPrompt!.historyDigest,
        });
        assert.equal(snap2.kind, "present");
        if (snap2.kind !== "present") return;
        assert.equal(snap2.epoch, snap1.epoch);
        assert.isDefined(snap2.verifiedPrompt);
        assert.equal(snap2.verifiedPrompt?.stepCursor, 5);
        assert.equal(snap2.verifiedPrompt?.prefixMatches, true);

        // Mutating an earlier USER_INPUT flips prefixMatches to false and invalidates verifyCursor.
        withDb((db) => {
          db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 0").run(
            Buffer.from("rewound turn 1"),
          );
        });
        const snap2Mutated = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyPrompt",
          beforeTipIdx: 3,
          requiredTexts: ["turn 2 text"],
          expectedPrefixDigest: snap1.verifiedPrompt!.historyDigest,
        });
        assert.equal(snap2Mutated.kind, "present");
        if (snap2Mutated.kind === "present") {
          assert.equal(snap2Mutated.verifiedPrompt?.prefixMatches, false);
        }
        const cursorAfterMutate = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyCursor",
          stepCursor: snap2.verifiedPrompt!.stepCursor,
          historyDigest: snap2.verifiedPrompt!.historyDigest,
        });
        assert.equal(cursorAfterMutate.kind, "present");
        if (cursorAfterMutate.kind === "present") {
          assert.equal(cursorAfterMutate.cursorStillValid, false);
        }

        // Compaction via step_type = 23 (CHECKPOINT) changes epoch and marks compacted.
        insertStep(7, CHECKPOINT, DONE, "checkpoint");
        const afterCheckpoint = yield* readAntigravityPromptHistoryEpoch(state, sessionId);
        assert.equal(afterCheckpoint.kind, "present");
        if (afterCheckpoint.kind !== "present") return;
        assert.equal(afterCheckpoint.compacted, true);
        assert.notEqual(afterCheckpoint.epoch, snap1.epoch);

        // Compaction via status = 5 (CLEARED) changes epoch again.
        insertStep(8, TOOL, CLEARED, "cleared");
        const afterCleared = yield* readAntigravityPromptHistoryEpoch(state, sessionId);
        assert.equal(afterCleared.kind, "present");
        if (afterCleared.kind !== "present") return;
        assert.notEqual(afterCleared.epoch, afterCheckpoint.epoch);

        // Non-DONE 15 or ERROR_MESSAGE 17 invalidates verifyCursor and verifyPrompt.
        insertStep(9, USER_INPUT, DONE, "turn 3");
        insertStep(10, PLANNER_RESPONSE, RUNNING, "incomplete reply");
        const incompletePrompt = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyPrompt",
          beforeTipIdx: 8,
          requiredTexts: ["turn 3"],
        });
        assert.equal(incompletePrompt.kind, "present");
        if (incompletePrompt.kind === "present")
          assert.isUndefined(incompletePrompt.verifiedPrompt);

        withDb((db) => {
          db.prepare("UPDATE steps SET status = ? WHERE idx = 10").run(DONE);
        });
        const cleanTurn3 = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyPrompt",
          beforeTipIdx: 8,
          requiredTexts: ["turn 3"],
        });
        assert.equal(cleanTurn3.kind, "present");
        if (cleanTurn3.kind !== "present" || cleanTurn3.verifiedPrompt === undefined) {
          assert.fail("expected cleanTurn3 verifiedPrompt");
          return;
        }
        insertStep(11, ERROR_MESSAGE, DONE, "upstream error");
        const cursorWithError = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyCursor",
          stepCursor: cleanTurn3.verifiedPrompt.stepCursor,
          historyDigest: cleanTurn3.verifiedPrompt.historyDigest,
        });
        assert.equal(cursorWithError.kind, "present");
        if (cursorWithError.kind === "present")
          assert.equal(cursorWithError.cursorStillValid, false);

        // Replacing the file with a new inode changes epoch even with identical rows.
        const epochBeforeReplace = afterCleared.epoch;
        const tmpCopy = path.join(conversations, "copy.db");
        yield* fs.copyFile(dbPath, tmpCopy);
        yield* fs.remove(dbPath);
        yield* fs.rename(tmpCopy, dbPath);
        const afterReplace = yield* readAntigravityPromptHistoryEpoch(state, sessionId);
        assert.equal(afterReplace.kind, "present");
        if (afterReplace.kind === "present") {
          assert.notEqual(afterReplace.epoch, epochBeforeReplace);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores TestClock jumps and lazily respawns after real wall-clock timeout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const state = profileAntigravityRuntimeState(profileDirectory);
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const sessionId = "session-timeout";
      const dbPath = path.join(conversations, `${sessionId}.db`);

      // Non-WAL rollback journal allows BEGIN EXCLUSIVE to block a reader for PRAGMA busy_timeout (100ms).
      const locker = new NodeSqlite.DatabaseSync(dbPath);
      try {
        locker.exec(
          "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
        );
        locker
          .prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)")
          .run(0, USER_INPUT, DONE, Buffer.from("hello"));
        locker
          .prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)")
          .run(1, PLANNER_RESPONSE, DONE, Buffer.from("world"));

        // Advancing TestClock must not trigger the real wall-clock timeout.
        yield* TestClock.adjust("10 seconds");
        const healthy = yield* readAntigravityPromptHistoryEpoch(state, sessionId);
        assert.equal(healthy.kind, "present");

        // Hold an exclusive lock so the worker blocks past a 15ms wall-clock timeout.
        locker.exec("BEGIN EXCLUSIVE");
        const timedOut = yield* readAntigravityPromptHistoryEpoch(state, sessionId, undefined, {
          timeoutMs: 15,
        });
        assert.deepEqual(timedOut, { kind: "unreadable" });
        locker.exec("COMMIT");
      } finally {
        locker.close();
      }

      // After timeout termination, the next read lazily respawns the worker and succeeds.
      const recovered = yield* readAntigravityPromptHistoryEpoch(state, sessionId);
      assert.equal(recovered.kind, "present");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "allows user symlinks at or above CLI conversations while keeping managed and below-container links rejected",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped();
        const realConversations = path.join(tmp, "external-conversations");
        yield* fs.makeDirectory(realConversations, { recursive: true });
        const sessionId = "session-symlink-cli";
        const dbPath = path.join(realConversations, `${sessionId}.db`);
        const db = new NodeSqlite.DatabaseSync(dbPath);
        try {
          db.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          db.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          ).run(0, USER_INPUT, DONE, Buffer.from("hello"));
          db.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          ).run(1, PLANNER_RESPONSE, DONE, Buffer.from("reply"));
        } finally {
          db.close();
        }

        // CLI: symlinked conversations directory is allowed.
        const cliRoot = path.join(tmp, "cli-root");
        yield* fs.makeDirectory(path.join(cliRoot, "antigravity-cli"), { recursive: true });
        yield* fs.symlink(
          realConversations,
          path.join(cliRoot, "antigravity-cli", "conversations"),
        );
        const cliState = { root: cliRoot, appFolder: "antigravity-cli" as const };
        const cliSnapshot = yield* readAntigravityPromptHistoryEpoch(cliState, sessionId);
        assert.equal(cliSnapshot.kind, "present");

        // CLI: watchAntigravityPromptOutcome also follows the symlinked conversations container.
        const check = yield* watchAntigravityPromptOutcome(cliState, sessionId);
        const writer = new NodeSqlite.DatabaseSync(dbPath);
        try {
          writer
            .prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)")
            .run(
              2,
              ERROR_MESSAGE,
              DONE,
              Buffer.from("Error 429, Message: Rate limited, Status: RESOURCE_EXHAUSTED"),
            );
        } finally {
          writer.close();
        }
        const outcome = yield* check({ stopReason: "end_turn" });
        assert.isDefined(outcome);
        assert.notEqual(outcome, "completed");
        if (outcome !== undefined && outcome !== "completed") {
          assert.equal(outcome.failure.class, "usage_limit");
        }

        // CLI: symlink below conversations/ is still rejected.
        yield* fs.symlink(dbPath, path.join(realConversations, "linked-session.db"));
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, "linked-session"), {
          kind: "unreadable",
        });

        // CLI: non-directory conversations maps to unreadable; missing target maps to missing.
        const cliFileRoot = path.join(tmp, "cli-file-root");
        yield* fs.makeDirectory(path.join(cliFileRoot, "antigravity-cli"), { recursive: true });
        yield* fs.writeFileString(
          path.join(cliFileRoot, "antigravity-cli", "conversations"),
          "not-a-dir",
        );
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(
            { root: cliFileRoot, appFolder: "antigravity-cli" },
            sessionId,
          ),
          { kind: "unreadable" },
        );

        const cliBrokenRoot = path.join(tmp, "cli-broken-root");
        yield* fs.makeDirectory(path.join(cliBrokenRoot, "antigravity-cli"), { recursive: true });
        yield* fs.symlink(
          path.join(tmp, "does-not-exist"),
          path.join(cliBrokenRoot, "antigravity-cli", "conversations"),
        );
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(
            { root: cliBrokenRoot, appFolder: "antigravity-cli" },
            sessionId,
          ),
          { kind: "missing" },
        );

        // Managed: symlinked conversations directory stays rejected.
        const managedRoot = path.join(tmp, "managed-root");
        yield* fs.makeDirectory(path.join(managedRoot, "antigravity-acp"), { recursive: true });
        yield* fs.symlink(
          realConversations,
          path.join(managedRoot, "antigravity-acp", "conversations"),
        );
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(
            profileAntigravityRuntimeState(managedRoot),
            sessionId,
          ),
          { kind: "unreadable" },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
