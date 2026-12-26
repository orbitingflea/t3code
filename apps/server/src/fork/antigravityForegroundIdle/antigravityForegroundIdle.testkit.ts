// oxlint-disable effecttsgo/node-builtin-import -- tests create temporary SQLite and filesystem fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";

import type { AntigravityStateLocation } from "../antigravityCliRuntime/antigravityStateContainer.ts";

export interface AntigravityDiskStepRow {
  readonly idx: number;
  readonly stepType: number;
  readonly status: number;
  readonly payload?: string | Uint8Array | null;
}

export function makeAntigravityDiskFixture(options?: {
  readonly appFolder?: "antigravity-acp" | "antigravity-cli";
  readonly prefix?: string;
}) {
  const appFolder = options?.appFolder ?? "antigravity-acp";
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), options?.prefix ?? "agy-fg-")),
  );
  const base = NodePath.join(root, appFolder);
  const conversationsDir = NodePath.join(base, "conversations");
  const brainDir = NodePath.join(base, "brain");
  NodeFS.mkdirSync(conversationsDir, { recursive: true });
  NodeFS.mkdirSync(brainDir, { recursive: true });
  const state: AntigravityStateLocation = { root, appFolder };

  const writeSummary = (
    sessionId: string,
    row: { readonly status: string; readonly notFullyIdle: number; readonly stepCount: number },
  ) => {
    const dbPath = NodePath.join(base, "conversation_summaries.db");
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          status TEXT NOT NULL DEFAULT "",
          not_fully_idle NUMERIC NOT NULL DEFAULT 0,
          step_count INTEGER NOT NULL DEFAULT 0
        );
      `);
      db.prepare(
        `INSERT OR REPLACE INTO conversation_summaries (conversation_id, status, not_fully_idle, step_count)
         VALUES (?, ?, ?, ?)`,
      ).run(sessionId, row.status, row.notFullyIdle, row.stepCount);
    } finally {
      db.close();
    }
  };

  const writeSteps = (sessionId: string, rows: ReadonlyArray<AntigravityDiskStepRow>) => {
    const dbPath = NodePath.join(conversationsDir, `${sessionId}.db`);
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS steps (
          idx INTEGER PRIMARY KEY,
          step_type INTEGER NOT NULL,
          status INTEGER,
          step_payload BLOB
        );
        DELETE FROM steps;
      `);
      const insert = db.prepare(
        "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
      );
      for (const row of rows) {
        const bytes =
          row.payload === undefined || row.payload === null
            ? null
            : typeof row.payload === "string"
              ? Buffer.from(row.payload, "utf8")
              : row.payload;
        insert.run(row.idx, row.stepType, row.status, bytes);
      }
    } finally {
      db.close();
    }
  };

  const writeTranscript = (sessionId: string, lines: ReadonlyArray<unknown>) => {
    const logsDir = NodePath.join(brainDir, sessionId, ".system_generated", "logs");
    NodeFS.mkdirSync(logsDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(logsDir, "transcript.jsonl"),
      `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
      "utf8",
    );
  };

  const messagesDir = (sessionId: string) =>
    NodePath.join(brainDir, sessionId, ".system_generated", "messages");

  const cleanup = () => {
    NodeFS.rmSync(root, { recursive: true, force: true });
  };

  return {
    root,
    base,
    brainDir,
    conversationsDir,
    state,
    writeSummary,
    writeSteps,
    writeTranscript,
    messagesDir,
    cleanup,
  };
}

export function makeStubAcpSessionRuntime(input: {
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult;
  readonly overrides?: Partial<AcpSessionRuntime.AcpSessionRuntime["Service"]>;
}): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  const { initializeResult, configOptions, startResult, overrides } = input;
  return {
    handleRequestPermission: () => Effect.void,
    handleElicitation: () => Effect.void,
    handleMcpConnect: () => Effect.void,
    handleMcpMessage: () => Effect.void,
    handleMcpDisconnect: () => Effect.void,
    handleMcpNotification: () => Effect.void,
    handleReadTextFile: () => Effect.void,
    handleWriteTextFile: () => Effect.void,
    handleCreateTerminal: () => Effect.void,
    handleTerminalOutput: () => Effect.void,
    handleTerminalWaitForExit: () => Effect.void,
    handleTerminalKill: () => Effect.void,
    handleTerminalRelease: () => Effect.void,
    handleSessionUpdate: () => Effect.void,
    handleElicitationComplete: () => Effect.void,
    handleUnknownExtRequest: () => Effect.void,
    handleUnknownExtNotification: () => Effect.void,
    handleExtRequest: () => Effect.void,
    handleExtNotification: () => Effect.void,
    initialize: () => Effect.succeed(initializeResult),
    newSession: () => Effect.succeed(startResult),
    start: () => Effect.succeed(startResult),
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    getModeState: Effect.undefined,
    getConfigOptions: Effect.succeed(configOptions),
    configOptionChanges: Stream.empty,
    loadSession: () => Effect.succeed(startResult),
    resumeSession: () => Effect.succeed(startResult),
    forkSession: () => Effect.succeed(startResult),
    listSessions: () => Effect.succeed({ sessions: [] }),
    closeSession: () => Effect.succeed({}),
    deleteSession: () => Effect.succeed({}),
    listProviders: Effect.succeed({ providers: [] }),
    setProvider: () => Effect.succeed({}),
    disableProvider: () => Effect.succeed({}),
    logout: Effect.succeed({}),
    prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
    cancel: Effect.void,
    containAfterClose: Effect.void,
    setMode: () => Effect.succeed({}),
    setSessionModel: () => Effect.succeed({}),
    setConfigOption: () => Effect.succeed({ configOptions }),
    setModel: () => Effect.void,
    request: () => Effect.succeed({}),
    notify: () => Effect.void,
    ...overrides,
  };
}
