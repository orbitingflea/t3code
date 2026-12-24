// oxlint-disable effecttsgo/node-builtin-import -- the suite seeds real session homes and
// ledger files on disk, outside the service's Effect FileSystem.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  UsageDay,
  type UsageProviderKind,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { usageSourceMessages } from "@t3tools/shared/usageFormat";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as AntigravityUsage from "../../provider/Drivers/AntigravityUsage.ts";
import * as ProviderHostLive from "../../provider/ProviderHostLive.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexUsageHistory from "../../usage/CodexUsageHistory.ts";
import * as UsageService from "../../usage/UsageService.ts";
import { USAGE_CALL_LEDGER_ENV } from "./callLedger.ts";
import { USAGE_SESSION_HOMES_ENV } from "./sessionHomes.ts";

const WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-07-31"),
  untilDay: UsageDay.make("2026-08-02"),
};
const LATER_WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-09-01"),
  untilDay: UsageDay.make("2026-09-02"),
};
const IN_WINDOW = "2026-08-01T10:00:00.000000Z";
const IN_LATER_WINDOW = "2026-09-01T10:00:00.000000Z";

const writeFile = async (path: string, content: string) => {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  await NodeFSP.writeFile(path, content);
};

const claudeTranscript = (sessionId: string, outputTokens: number) =>
  `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: `req_${sessionId}`,
    sessionId,
    message: {
      id: `msg_${sessionId}`,
      model: "claude-fable-5",
      usage: { input_tokens: 10, output_tokens: outputTokens },
    },
  })}\n`;

const codexRollout = (sessionId: string, ...outputTokens: ReadonlyArray<number>) =>
  [
    { type: "session_meta", payload: { id: sessionId, model_provider: "openai" } },
    { type: "turn_context", payload: { model: "gpt-6-astra", turn_id: "turn" } },
    ...outputTokens.map((tokens, index) => ({
      type: "event_msg",
      timestamp: `2026-08-01T10:00:0${index}Z`,
      payload: {
        type: "token_count",
        info: { last_token_usage: { input_tokens: 0, output_tokens: tokens } },
      },
    })),
  ]
    .map((record) => JSON.stringify(record))
    .join("\n") + "\n";

// One Antigravity step with 100 input and 7 output tokens on 2026-08-01T10:00Z.
const writeAntigravityConversation = async (path: string) => {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(path);
  try {
    db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
    const metadata = new Uint8Array([
      0x4a,
      4,
      0x10,
      100,
      0x18,
      7,
      ...Buffer.from("420608a087b7d306", "hex"),
    ]);
    db.prepare("INSERT INTO steps VALUES (?, ?)").run(0, metadata);
  } finally {
    db.close();
  }
};

interface LedgerCall {
  readonly runner: string;
  readonly written?: string;
  readonly model?: string;
  readonly input?: number | null;
  readonly cacheRead?: number | null;
  readonly cacheWrite?: number | null;
  readonly output?: number | null;
  readonly session?: string | null;
}

let nextCallId = 0;
const appendLedgerCalls = async (path: string, calls: ReadonlyArray<LedgerCall>) => {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_call (
      call_id TEXT PRIMARY KEY,
      written TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      source TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      runner TEXT NOT NULL,
      model TEXT NOT NULL,
      effort TEXT NOT NULL,
      workspace_kind TEXT NOT NULL,
      tools_kind TEXT NOT NULL,
      status TEXT NOT NULL,
      error_kind TEXT,
      error_message TEXT NOT NULL,
      input_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_write_tokens INTEGER,
      output_tokens INTEGER,
      context_tokens INTEGER,
      home_isolated INTEGER NOT NULL,
      native_session_id TEXT,
      peak_memory_mb INTEGER,
      prompt TEXT,
      reply TEXT,
      transcript_zlib BLOB
    )`);
    db.exec("CREATE INDEX IF NOT EXISTS agent_call_written ON agent_call (written)");
    const insert = db.prepare(
      `INSERT INTO agent_call (call_id, written, duration_ms, source, tags_json, runner, model,
         effort, workspace_kind, tools_kind, status, error_message, input_tokens,
         cache_read_tokens, cache_write_tokens, output_tokens, home_isolated, native_session_id)
       VALUES (?, ?, 1, 'test', '{}', ?, ?, 'high', 'host', 'none', 'ok', '', ?, ?, ?, ?, 0, ?)`,
    );
    for (const call of calls) {
      nextCallId += 1;
      insert.run(
        `call-${nextCallId}`,
        call.written ?? IN_WINDOW,
        call.runner,
        call.model ?? "ledger-model",
        call.input ?? null,
        call.cacheRead ?? null,
        call.cacheWrite ?? null,
        call.output === undefined ? 1 : call.output,
        call.session === undefined ? `ledger-session-${nextCallId}` : call.session,
      );
    }
  } finally {
    db.close();
  }
};

const instance = (
  driver: string,
  usageAccess: ProviderInstanceConfig["usageAccess"],
  config?: ProviderInstanceConfig["config"],
) =>
  [
    ProviderInstanceId.make(driver),
    {
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      ...(usageAccess === undefined ? {} : { usageAccess }),
      ...(config === undefined ? {} : { config }),
    },
  ] as const;

const setup = Effect.gen(function* () {
  const home = yield* Effect.promise(async () =>
    NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "extra-usage-test-"))),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
  );
  const settings = (access: {
    readonly [Provider in "claude" | "codex" | "antigravity"]?: "allowed" | "denied";
  }) => ({
    providerInstances: Object.fromEntries([
      instance("claudeAgent", access.claude, { homePath: NodePath.join(home, "claude") }),
      instance("codex", access.codex, { homePath: NodePath.join(home, "codex") }),
      instance("antigravity", access.antigravity),
      // Their readers never start: the default instances would otherwise be asked about.
      ...["muse", "pi", "opencode", "cursor"].map(
        (driver) =>
          [
            ProviderInstanceId.make(driver),
            { driver: ProviderDriverKind.make(driver), enabled: false },
          ] as const,
      ),
    ]),
  });
  return {
    home,
    roots: NodePath.join(home, "session-homes"),
    ledger: NodePath.join(home, "ledger", "calls.sqlite"),
    settings,
    everyone: settings({ claude: "allowed", codex: "allowed", antigravity: "allowed" }),
  };
});

const layerService = (input: {
  readonly prefix: string;
  readonly home: string;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly environment?: NodeJS.ProcessEnv;
}) =>
  Layer.fresh(CursorUsageAccounts.layer).pipe(
    Layer.provide(CursorAccountReader.layer),
    Layer.provideMerge(AntigravityUsage.layer),
    Layer.provideMerge(MuseUsageHome.layer),
    Layer.provideMerge(ProviderHostLive.layer),
    Layer.provideMerge(CodexUsageHistory.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
    Layer.provideMerge(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
    Layer.provideMerge(
      Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedNone }),
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), NodePath.join(input.home, input.prefix)),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
    Layer.provideMerge(Layer.succeed(HostProcess.Hostname, "usage-test-host")),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, input.home)),
    Layer.provideMerge(ServerSettings.layerTest(input.settings)),
    Layer.provideMerge(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}))),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(HostProcess.Environment, {
        HOME: input.home,
        ANTIGRAVITY_DATA_DIR: NodePath.join(input.home, "antigravity"),
        XDG_CONFIG_HOME: NodePath.join(input.home, "config"),
        ...input.environment,
      }),
    ),
  );

const outputTokens = (summary: UsageSummary, provider: UsageProviderKind, sourcePath?: string) =>
  summary.buckets
    .filter(
      (bucket) =>
        bucket.provider === provider &&
        (sourcePath === undefined || bucket.sourcePath === sourcePath),
    )
    .reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);

const sourcesAt = (summary: UsageSummary, path: string) =>
  summary.sources.filter((source) => source.fingerprint.resolvedHomePath === path);

const providersAt = (summary: UsageSummary, path: string) =>
  sourcesAt(summary, path)
    .map((source) => source.fingerprint.provider)
    .sort();

describe("extra usage sources", () => {
  it.effect("reads what the built-in readers read when nothing is configured", () =>
    Effect.gen(function* () {
      const { home, everyone } = yield* setup;
      yield* Effect.promise(() =>
        writeFile(
          NodePath.join(home, "claude", "projects", "proj", "own.jsonl"),
          claudeTranscript("own", 5),
        ),
      );
      const read = (prefix: string, environment?: NodeJS.ProcessEnv) =>
        Effect.gen(function* () {
          const service = yield* UsageService.make;
          return yield* service.readSummary(WINDOW);
        }).pipe(
          Effect.provide(
            layerService({
              prefix,
              home,
              settings: everyone,
              ...(environment === undefined ? {} : { environment }),
            }),
          ),
        );
      const unset = yield* read("unset");
      const missing = yield* read("missing", {
        [USAGE_SESSION_HOMES_ENV]: [
          NodePath.join(home, "no-session-homes"),
          NodePath.join(home, "claude", "projects", "proj", "own.jsonl"),
        ].join(NodePath.delimiter),
        [USAGE_CALL_LEDGER_ENV]: `${NodePath.join(home, "no-ledger.sqlite")}${NodePath.delimiter}`,
      });
      assert.strictEqual(outputTokens(unset, "claude"), 5);
      assert.deepStrictEqual(missing.buckets, unset.buckets);
      const described = (summary: UsageSummary) =>
        summary.sources
          .map(({ fingerprint, status, message }) => ({
            provider: fingerprint.provider,
            path: fingerprint.resolvedHomePath.replace(/\b(?:unset|missing)\b/, "state"),
            status,
            message,
          }))
          .sort((a, b) => `${a.provider}${a.path}`.localeCompare(`${b.provider}${b.path}`));
      assert.deepStrictEqual(described(missing), described(unset));
    }),
  );

  it.effect("reads every session home below a root as one source per provider", () =>
    Effect.gen(function* () {
      const { home, roots, everyone } = yield* setup;
      const second = NodePath.join(home, "more-session-homes");
      yield* Effect.promise(async () => {
        await writeFile(
          NodePath.join(roots, "one", "claude", "projects", "proj", "a.jsonl"),
          claudeTranscript("a", 5),
        );
        await writeFile(
          NodePath.join(roots, "two", "claude", "projects", "proj", "b.jsonl"),
          claudeTranscript("b", 7),
        );
        await writeFile(
          NodePath.join(second, "three", "claude", "projects", "proj", "c.jsonl"),
          claudeTranscript("c", 11),
        );
        // Bookkeeping folders of the root and files beside the provider folders are not sessions.
        for (const name of ["_templates", ".trash"]) {
          await writeFile(
            NodePath.join(roots, name, "claude", "projects", "proj", `${name}.jsonl`),
            claudeTranscript(name, 1000),
          );
        }
        await writeFile(
          NodePath.join(roots, "one", "notes", "stray.jsonl"),
          claudeTranscript("stray", 1000),
        );
        await writeFile(
          NodePath.join(roots, "one", "codex", "sessions", "2026", "rollout.jsonl"),
          codexRollout("rollout", 3),
        );
        await writeAntigravityConversation(
          NodePath.join(roots, "two", "gemini", "antigravity-cli", "conversations", "chat.db"),
        );
        await writeAntigravityConversation(
          NodePath.join(roots, "one", "gemini", "antigravity-cli", "conversations", "talk.db"),
        );
      });
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const summary = yield* service.readSummary(WINDOW);
        assert.strictEqual(outputTokens(summary, "claude", roots), 12);
        assert.strictEqual(outputTokens(summary, "claude", second), 11);
        assert.strictEqual(outputTokens(summary, "claude"), 23);
        assert.strictEqual(outputTokens(summary, "codex", roots), 3);
        assert.strictEqual(outputTokens(summary, "antigravity", roots), 14);
        assert.deepStrictEqual(providersAt(summary, roots), ["antigravity", "claude", "codex"]);
        assert.deepStrictEqual(
          sourcesAt(summary, roots).map((source) => source.status),
          ["ok", "ok", "ok"],
        );
        // A second read answers from saved files although two providers share the root.
        yield* service.awaitPersisted;
        const saved = yield* service.readSummary({ ...WINDOW, provisional: true });
        assert.isTrue(saved.sources.some((source) => source.refreshing === true));
        assert.deepStrictEqual(saved.buckets, summary.buckets);
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "state",
            home,
            settings: everyone,
            environment: {
              [USAGE_SESSION_HOMES_ENV]: [roots, second].join(NodePath.delimiter),
            },
          }),
        ),
      );
    }),
  );

  it.effect("keeps the saved history of a deleted session home", () =>
    Effect.gen(function* () {
      const { home, roots, everyone } = yield* setup;
      yield* Effect.promise(async () => {
        await writeFile(
          NodePath.join(roots, "kept", "claude", "projects", "proj", "kept.jsonl"),
          claudeTranscript("kept", 5),
        );
        await writeFile(
          NodePath.join(roots, "gone", "claude", "projects", "proj", "gone.jsonl"),
          claudeTranscript("gone", 7),
        );
        await writeFile(
          NodePath.join(roots, "gone", "codex", "sessions", "rollout.jsonl"),
          codexRollout("gone-rollout", 3),
        );
      });
      const layer = layerService({
        prefix: "state",
        home,
        settings: everyone,
        environment: { [USAGE_SESSION_HOMES_ENV]: roots },
      });
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const before = yield* service.readSummary(WINDOW);
        assert.strictEqual(outputTokens(before, "claude", roots), 12);
        yield* Effect.promise(() =>
          NodeFSP.rm(NodePath.join(roots, "gone"), { recursive: true, force: true }),
        );
        const after = yield* service.readSummary(WINDOW);
        assert.strictEqual(outputTokens(after, "claude", roots), 12);
        assert.strictEqual(outputTokens(after, "codex", roots), 3);
        yield* service.awaitPersisted;
      }).pipe(Effect.provide(layer));
      // A restarted server reads the deleted home's usage from the saved scan cache.
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const restarted = yield* service.readSummary(WINDOW);
        assert.strictEqual(outputTokens(restarted, "claude", roots), 12);
        assert.strictEqual(outputTokens(restarted, "codex", roots), 3);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reads session homes and ledger calls only for providers the user allowed", () =>
    Effect.gen(function* () {
      const { home, roots, ledger, settings } = yield* setup;
      yield* Effect.promise(async () => {
        await writeFile(
          NodePath.join(roots, "one", "claude", "projects", "proj", "a.jsonl"),
          claudeTranscript("a", 5),
        );
        await writeFile(
          NodePath.join(roots, "one", "codex", "sessions", "rollout.jsonl"),
          codexRollout("rollout", 3),
        );
        await writeAntigravityConversation(
          NodePath.join(roots, "one", "gemini", "antigravity-cli", "conversations", "chat.db"),
        );
        await appendLedgerCalls(ledger, [
          { runner: "claude", output: 20 },
          { runner: "codex", output: 30 },
          { runner: "agy", output: 40 },
        ]);
      });
      const read = (prefix: string, access: Parameters<typeof settings>[0]) =>
        Effect.gen(function* () {
          const service = yield* UsageService.make;
          return yield* service.readSummary(WINDOW);
        }).pipe(
          Effect.provide(
            layerService({
              prefix,
              home,
              settings: settings(access),
              environment: { [USAGE_SESSION_HOMES_ENV]: roots, [USAGE_CALL_LEDGER_ENV]: ledger },
            }),
          ),
        );
      const claudeOnly = yield* read("claude-only", { claude: "allowed", codex: "denied" });
      assert.deepStrictEqual(providersAt(claudeOnly, roots), ["claude"]);
      assert.deepStrictEqual(providersAt(claudeOnly, ledger), ["claude"]);
      assert.strictEqual(outputTokens(claudeOnly, "claude"), 25);
      assert.strictEqual(outputTokens(claudeOnly, "codex"), 0);
      assert.strictEqual(outputTokens(claudeOnly, "antigravity"), 0);
      const nobody = yield* read("nobody", {});
      assert.deepStrictEqual(nobody.buckets, []);
      assert.deepStrictEqual([...providersAt(nobody, roots), ...providersAt(nobody, ledger)], []);
    }),
  );

  it.effect("counts a ledger call once, from disk when its session was also read there", () =>
    Effect.gen(function* () {
      const { home, roots, ledger, everyone } = yield* setup;
      const copy = NodePath.join(home, "ledger", "copy.sqlite");
      const sameLedger = NodePath.join(home, "ledger", "same.sqlite");
      yield* Effect.promise(async () => {
        await writeFile(
          NodePath.join(home, "claude", "projects", "proj", "own.jsonl"),
          claudeTranscript("own", 5),
        );
        await writeFile(
          NodePath.join(roots, "one", "claude", "projects", "proj", "a.jsonl"),
          claudeTranscript("a", 7),
        );
        await writeFile(
          NodePath.join(roots, "one", "codex", "sessions", "rollout.jsonl"),
          codexRollout("rollout", 3),
        );
        await writeAntigravityConversation(
          NodePath.join(roots, "one", "gemini", "antigravity-cli", "conversations", "chat.db"),
        );
        await appendLedgerCalls(ledger, [
          { runner: "claude", session: "own", output: 1000 },
          { runner: "claude", session: "a", output: 1000 },
          { runner: "codex", session: "rollout", output: 1000 },
          { runner: "agy", session: "chat", output: 1000 },
          // A session id on disk for another provider is a different session.
          { runner: "claude", session: "rollout", output: 2 },
          {
            runner: "claude",
            model: "ledger-cached",
            input: 10,
            cacheRead: 30,
            cacheWrite: 40,
            output: 20,
          },
          { runner: "claude", session: null, output: 4 },
          { runner: "codex", model: "gpt-6-astra", output: 30 },
          { runner: "agy", model: "gemini-4-neon-high", output: 40 },
          { runner: "claude", output: 0 },
          { runner: "claude", output: null },
          { runner: "claude", model: "<synthetic>", output: 1000 },
          { runner: "claude", written: "not a time", output: 1000 },
          { runner: "claude", written: "2026-06-01T10:00:00.000000Z", output: 1000 },
          { runner: "other", output: 1000 },
        ]);
        await appendLedgerCalls(copy, [{ runner: "codex", output: 50 }]);
        await NodeFSP.link(ledger, sameLedger);
      });
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const summary = yield* service.readSummary(WINDOW);
        assert.strictEqual(outputTokens(summary, "claude", ledger), 26);
        assert.strictEqual(outputTokens(summary, "codex", ledger), 30);
        assert.strictEqual(outputTokens(summary, "antigravity", ledger), 40);
        assert.strictEqual(outputTokens(summary, "codex", copy), 50);
        assert.strictEqual(outputTokens(summary, "claude"), 38);
        assert.strictEqual(outputTokens(summary, "codex"), 83);
        assert.strictEqual(outputTokens(summary, "antigravity"), 47);
        assert.deepStrictEqual(providersAt(summary, ledger), ["antigravity", "claude", "codex"]);
        assert.deepStrictEqual(providersAt(summary, copy), ["codex"]);
        assert.deepStrictEqual(providersAt(summary, sameLedger), []);
        const cached = summary.buckets.find(
          (bucket) => bucket.sourcePath === ledger && bucket.totals.cachedInputTokens > 0,
        );
        assert.deepStrictEqual(cached?.totals, {
          uncachedInputTokens: 10,
          cachedInputTokens: 30,
          cacheCreationTokens: 40,
          outputTokens: 20,
          reasoningTokens: 0,
        });
        assert.strictEqual(
          sourcesAt(summary, ledger).find((source) => source.fingerprint.provider === "claude")
            ?.distinctSessions,
          3,
        );
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "state",
            home,
            settings: everyone,
            environment: {
              [USAGE_SESSION_HOMES_ENV]: roots,
              // One ledger listed under two names is read once.
              [USAGE_CALL_LEDGER_ENV]: [ledger, copy, sameLedger].join(NodePath.delimiter),
            },
          }),
        ),
      );
    }),
  );

  it.effect("reads calls appended to a ledger and older calls for a wider window", () =>
    Effect.gen(function* () {
      const { home, ledger, everyone } = yield* setup;
      yield* Effect.promise(() =>
        appendLedgerCalls(ledger, [
          { runner: "claude", written: IN_LATER_WINDOW, output: 7 },
          { runner: "claude", output: 5 },
        ]),
      );
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        assert.strictEqual(outputTokens(yield* service.readSummary(LATER_WINDOW), "claude"), 7);
        yield* Effect.promise(() =>
          appendLedgerCalls(ledger, [
            { runner: "claude", written: IN_LATER_WINDOW, output: 11 },
            // Committed after a later call: writers do not commit in clock order.
            { runner: "claude", written: "2026-08-31T23:00:00.000000Z", output: 1000 },
            { runner: "claude", output: 13 },
          ]),
        );
        assert.strictEqual(outputTokens(yield* service.readSummary(LATER_WINDOW), "claude"), 18);
        assert.strictEqual(outputTokens(yield* service.readSummary(WINDOW), "claude"), 18);
        assert.strictEqual(outputTokens(yield* service.readSummary(LATER_WINDOW), "claude"), 18);
        // An emptied ledger numbers its rows from the start again.
        yield* Effect.promise(async () => {
          const db = new NodeSqlite.DatabaseSync(ledger);
          db.exec("DELETE FROM agent_call");
          db.close();
          await appendLedgerCalls(ledger, [
            { runner: "claude", written: IN_LATER_WINDOW, output: 2 },
          ]);
        });
        assert.strictEqual(outputTokens(yield* service.readSummary(LATER_WINDOW), "claude"), 2);
        // A replaced ledger is read again from its start, however many rows it holds.
        yield* Effect.promise(async () => {
          await NodeFSP.rename(ledger, `${ledger}.old`);
          await appendLedgerCalls(
            ledger,
            Array.from({ length: 6 }, () => ({
              runner: "claude",
              written: IN_LATER_WINDOW,
              output: 1,
            })),
          );
        });
        assert.strictEqual(outputTokens(yield* service.readSummary(LATER_WINDOW), "claude"), 6);
        // A VACUUM after deletions can renumber rowids while new inserts raise max(rowid) back up.
        yield* Effect.promise(async () => {
          const db = new NodeSqlite.DatabaseSync(ledger);
          db.exec("DELETE FROM agent_call WHERE rowid <= 3");
          db.exec("VACUUM");
          db.close();
          await appendLedgerCalls(ledger, [
            { runner: "claude", written: IN_LATER_WINDOW, output: 10 },
            { runner: "claude", written: IN_LATER_WINDOW, output: 20 },
            { runner: "claude", written: IN_LATER_WINDOW, output: 30 },
            { runner: "claude", written: IN_LATER_WINDOW, output: 40 },
          ]);
        });
        assert.strictEqual(outputTokens(yield* service.readSummary(LATER_WINDOW), "claude"), 103);
        // Uncheckpointed WAL rows stay visible to the read-only ledger scan while a writer is open.
        const walWriter = new NodeSqlite.DatabaseSync(ledger);
        try {
          walWriter.exec("PRAGMA journal_mode = WAL");
          walWriter.exec("PRAGMA wal_autocheckpoint = 0");
          nextCallId += 1;
          walWriter
            .prepare(
              `INSERT INTO agent_call (call_id, written, duration_ms, source, tags_json, runner, model,
                 effort, workspace_kind, tools_kind, status, error_message, input_tokens,
                 cache_read_tokens, cache_write_tokens, output_tokens, home_isolated, native_session_id)
               VALUES (?, ?, 1, 'test', '{}', 'claude', 'ledger-model', 'high', 'host', 'none', 'ok', '', null, null, null, 17, 0, ?)`,
            )
            .run(`call-${nextCallId}`, IN_LATER_WINDOW, `ledger-session-${nextCallId}`);
          assert.strictEqual(outputTokens(yield* service.readSummary(LATER_WINDOW), "claude"), 120);
        } finally {
          walWriter.close();
        }
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "state",
            home,
            settings: everyone,
            environment: { [USAGE_CALL_LEDGER_ENV]: ledger },
          }),
        ),
      );
    }),
  );

  it.effect("marks an unreadable ledger partial and still reads the other sources", () =>
    Effect.gen(function* () {
      const { home, ledger, settings } = yield* setup;
      const other = NodePath.join(home, "ledger", "other.sqlite");
      yield* Effect.promise(async () => {
        await writeFile(
          NodePath.join(home, "claude", "projects", "proj", "own.jsonl"),
          claudeTranscript("own", 5),
        );
        await writeFile(ledger, "not a database");
        const db = new NodeSqlite.DatabaseSync(other);
        db.exec("CREATE TABLE unrelated (id INTEGER)");
        db.close();
      });
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const summary = yield* service.readSummary(WINDOW);
        assert.strictEqual(outputTokens(summary, "claude"), 5);
        for (const path of [ledger, other]) {
          assert.deepStrictEqual(providersAt(summary, path), ["claude", "codex"]);
          for (const source of sourcesAt(summary, path)) {
            assert.strictEqual(source.status, "partial");
            assert.isString(source.message);
          }
        }
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "state",
            home,
            settings: settings({ claude: "allowed", codex: "allowed" }),
            environment: { [USAGE_CALL_LEDGER_ENV]: [ledger, other].join(NodePath.delimiter) },
          }),
        ),
      );
    }),
  );

  it.effect(
    "reads Codex archived_sessions in standard homes without double-counting moved rollouts",
    () =>
      Effect.gen(function* () {
        const { home, ledger, everyone } = yield* setup;
        const sessionsRoot = NodePath.join(home, "codex", "sessions");
        const sessions = NodePath.join(sessionsRoot, "2026", "08", "01");
        const archived = NodePath.join(home, "codex", "archived_sessions");
        const activePath = NodePath.join(sessions, "active.jsonl");
        const growingPath = NodePath.join(sessions, "growing.jsonl");
        yield* Effect.promise(async () => {
          await writeFile(activePath, codexRollout("active", 5));
          await writeFile(growingPath, codexRollout("growing", 7));
          await appendLedgerCalls(ledger, [
            { runner: "codex", session: "pre-archived", output: 1000 },
            { runner: "codex", session: "active", output: 1000 },
          ]);
        });
        const layer = layerService({
          prefix: "codex-archived-standard",
          home,
          settings: everyone,
          environment: { [USAGE_CALL_LEDGER_ENV]: ledger },
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          // Without archived_sessions on disk, scanning succeeds cleanly and supports provisional reads.
          const beforeArchive = yield* service.readSummary(WINDOW);
          assert.strictEqual(outputTokens(beforeArchive, "codex", sessionsRoot), 12);
          assert.deepStrictEqual(usageSourceMessages(beforeArchive.sources), []);
          yield* service.awaitPersisted;
          const provisional = yield* service.readSummary({ ...WINDOW, provisional: true });
          assert.isTrue(provisional.sources.some((source) => source.refreshing === true));
          assert.deepStrictEqual(provisional.buckets, beforeArchive.buckets);

          // Moving an already-scanned rollout unchanged into archived_sessions does not double-count tokens or sessions.
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(archived, { recursive: true });
            await NodeFSP.rename(activePath, NodePath.join(archived, "active.jsonl"));
          });
          const afterUnchangedMove = yield* service.readSummary(WINDOW);
          assert.strictEqual(outputTokens(afterUnchangedMove, "codex", sessionsRoot), 12);
          assert.strictEqual(sourcesAt(afterUnchangedMove, sessionsRoot)[0]?.distinctSessions, 2);
          // `active` is deduplicated from the ledger; only unarchived `pre-archived` remains there.
          assert.strictEqual(outputTokens(afterUnchangedMove, "codex", ledger), 1000);

          // Archive growing with an extra turn plus a rollout that was archived before any scan.
          yield* Effect.promise(async () => {
            await writeFile(
              NodePath.join(archived, "growing.jsonl"),
              codexRollout("growing", 7, 11),
            );
            await NodeFSP.rm(growingPath);
            await writeFile(
              NodePath.join(archived, "pre-archived.jsonl"),
              codexRollout("pre-archived", 13),
            );
          });
          const afterArchive = yield* service.readSummary(WINDOW);
          assert.strictEqual(outputTokens(afterArchive, "codex"), 36);
          assert.strictEqual(outputTokens(afterArchive, "codex", ledger), 0);
          assert.deepStrictEqual(usageSourceMessages(afterArchive.sources), []);
          yield* service.awaitPersisted;
        }).pipe(Effect.provide(layer));

        // Retained archived history survives deletion and server restart.
        yield* Effect.promise(() => NodeFSP.rm(archived, { recursive: true, force: true }));
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const restarted = yield* service.readSummary(WINDOW);
          assert.strictEqual(outputTokens(restarted, "codex"), 36);
          assert.strictEqual(outputTokens(restarted, "codex", ledger), 0);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "reads Codex archived_sessions in session homes without double-counting moved rollouts",
    () =>
      Effect.gen(function* () {
        const { home, roots, ledger, everyone } = yield* setup;
        const activePath = NodePath.join(roots, "one", "codex", "sessions", "2026", "active.jsonl");
        const archivedOne = NodePath.join(roots, "one", "codex", "archived_sessions");
        const archivedTwo = NodePath.join(roots, "two", "codex", "archived_sessions");
        yield* Effect.promise(async () => {
          await writeFile(activePath, codexRollout("session-one", 5));
          // Session home two has only archived_sessions and no sessions directory.
          await writeFile(
            NodePath.join(archivedTwo, "only-archived.jsonl"),
            codexRollout("session-two", 13),
          );
          await appendLedgerCalls(ledger, [
            { runner: "codex", session: "session-one", output: 1000 },
            { runner: "codex", session: "session-two", output: 1000 },
          ]);
        });
        const layer = layerService({
          prefix: "codex-archived-session-homes",
          home,
          settings: everyone,
          environment: { [USAGE_SESSION_HOMES_ENV]: roots, [USAGE_CALL_LEDGER_ENV]: ledger },
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const before = yield* service.readSummary(WINDOW);
          assert.strictEqual(outputTokens(before, "codex", roots), 18);
          assert.strictEqual(outputTokens(before, "codex", ledger), 0);
          assert.strictEqual(
            sourcesAt(before, roots).find((source) => source.fingerprint.provider === "codex")
              ?.distinctSessions,
            2,
          );

          // Move session-one into archived_sessions with an extra turn appended before archiving.
          yield* Effect.promise(async () => {
            await NodeFSP.rm(activePath);
            await writeFile(
              NodePath.join(archivedOne, "active.jsonl"),
              codexRollout("session-one", 5, 11),
            );
          });
          const afterMove = yield* service.readSummary(WINDOW);
          assert.strictEqual(outputTokens(afterMove, "codex", roots), 29);
          assert.strictEqual(outputTokens(afterMove, "codex", ledger), 0);
          assert.strictEqual(
            sourcesAt(afterMove, roots).find((source) => source.fingerprint.provider === "codex")
              ?.distinctSessions,
            2,
          );
          yield* service.awaitPersisted;
        }).pipe(Effect.provide(layer));

        // Deleting both session homes preserves archived usage across restart.
        yield* Effect.promise(async () => {
          await NodeFSP.rm(NodePath.join(roots, "one"), { recursive: true, force: true });
          await NodeFSP.rm(NodePath.join(roots, "two"), { recursive: true, force: true });
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const restarted = yield* service.readSummary(WINDOW);
          assert.strictEqual(outputTokens(restarted, "codex", roots), 29);
          assert.strictEqual(
            sourcesAt(restarted, roots).find((source) => source.fingerprint.provider === "codex")
              ?.distinctSessions,
            2,
          );
        }).pipe(Effect.provide(layer));
      }),
  );
});
