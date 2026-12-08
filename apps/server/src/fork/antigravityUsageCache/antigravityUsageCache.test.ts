// @effect-diagnostics nodeBuiltinImport:off -- tests seed real SQLite databases, symlinks, and temp directories on disk.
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
  UsageDay,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as AntigravityUsage from "../../provider/Drivers/AntigravityUsage.ts";
import {
  makeAntigravityUsageCache,
  readAntigravityUsage,
  type CachedDatabase,
} from "../../provider/Drivers/antigravityUsageReader.ts";
import * as ProviderHostLive from "../../provider/ProviderHostLive.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexUsageHistory from "../../usage/CodexUsageHistory.ts";
import * as UsageService from "../../usage/UsageService.ts";
import { USAGE_SESSION_HOMES_ENV } from "../extraUsageSources/sessionHomes.ts";
import {
  ANTIGRAVITY_USAGE_CACHE_FILE_NAME,
  decodeAntigravityDiskCache,
  encodeAntigravityDiskCache,
  toCachedProviderScans,
} from "./diskCache.ts";
import { makeFastAntigravityReader } from "./fastReader.ts";
import { AntigravityUsageProvisional, makeAntigravityUsageCacheStore } from "./index.ts";

const WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-07-31"),
  untilDay: UsageDay.make("2026-08-02"),
};

// 2026-08-01T10:00:00Z in seconds
const IN_WINDOW_SEC = Math.floor(Date.parse("2026-08-01T10:00:00Z") / 1000);
// 2026-06-01T10:00:00Z in seconds
const BEFORE_WINDOW_SEC = Math.floor(Date.parse("2026-06-01T10:00:00Z") / 1000);

function protoNumber(field: number, value: number): number[] {
  const varint = (number: number) => {
    const bytes: number[] = [];
    do {
      const byte = number % 128;
      number = Math.floor(number / 128);
      bytes.push(byte + (number > 0 ? 128 : 0));
    } while (number > 0);
    return bytes;
  };
  return [...varint(field * 8), ...varint(value)];
}

function protoBytes(field: number, bytes: readonly number[]): number[] {
  const encoded = protoNumber(field, bytes.length);
  encoded[0] = encoded[0]! + 2;
  return [...encoded, ...bytes];
}

function protoText(field: number, value: string): number[] {
  return protoBytes(field, [...Buffer.from(value)]);
}

async function seedSqlite(filePath: string, seed: (db: NodeSqlite.DatabaseSync) => void) {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(filePath);
  try {
    seed(db);
  } finally {
    db.close();
  }
}

function stepBlob(options: {
  readonly modelId?: number;
  readonly inputTokens: number;
  readonly outputTokens?: number;
  readonly responseId?: string;
  readonly providerId?: string;
  readonly timestampSec?: number;
}): Uint8Array {
  const usage: number[] = [
    ...(options.modelId === undefined ? [] : protoNumber(1, options.modelId)),
    ...protoNumber(2, options.inputTokens),
    ...(options.outputTokens === undefined ? [] : protoNumber(3, options.outputTokens)),
    ...(options.responseId === undefined ? [] : protoText(11, options.responseId)),
    ...(options.providerId === undefined ? [] : protoText(12, options.providerId)),
  ];
  return new Uint8Array([
    ...protoBytes(9, usage),
    ...(options.timestampSec === undefined
      ? []
      : protoBytes(8, protoNumber(1, options.timestampSec))),
  ]);
}

function generationBlob(options: {
  readonly modelId?: number;
  readonly modelName?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly responseId?: string;
  readonly providerId?: string;
  readonly timestampSec?: number;
}): Uint8Array {
  const usage: number[] = [
    ...(options.modelId === undefined ? [] : protoNumber(1, options.modelId)),
    ...(options.inputTokens === undefined ? [] : protoNumber(2, options.inputTokens)),
    ...(options.outputTokens === undefined ? [] : protoNumber(3, options.outputTokens)),
    ...(options.responseId === undefined ? [] : protoText(11, options.responseId)),
    ...(options.providerId === undefined ? [] : protoText(12, options.providerId)),
  ];
  return new Uint8Array(
    protoBytes(1, [
      ...(options.modelId === undefined ? [] : protoNumber(3, options.modelId)),
      ...(options.modelName === undefined ? [] : protoText(19, options.modelName)),
      ...(usage.length === 0 ? [] : protoBytes(4, usage)),
      ...(options.timestampSec === undefined
        ? []
        : protoBytes(9, protoBytes(4, protoNumber(1, options.timestampSec)))),
    ]),
  );
}

const tempRoot = Effect.gen(function* () {
  const dir = yield* Effect.promise(async () =>
    NodeFSP.realpath(
      await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "antigravity-usage-cache-test-")),
    ),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
  return dir;
});

const instanceEntry = (
  id: string,
  driver: string,
  usageAccess?: ProviderInstanceConfig["usageAccess"],
  environment?: ProviderInstanceConfig["environment"],
) =>
  [
    ProviderInstanceId.make(id),
    {
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      ...(usageAccess === undefined ? {} : { usageAccess }),
      ...(environment === undefined ? {} : { environment }),
    },
  ] as const;

const makeServiceLayer = (input: {
  readonly home: string;
  readonly statePrefix: string;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly environment?: NodeJS.ProcessEnv;
}) =>
  Layer.fresh(CursorUsageAccounts.layer).pipe(
    Layer.provide(CursorAccountReader.layer),
    Layer.provideMerge(Layer.fresh(AntigravityUsage.layer)),
    Layer.provideMerge(MuseUsageHome.layer),
    Layer.provideMerge(ProviderHostLive.layer),
    Layer.provideMerge(CodexUsageHistory.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
    Layer.provideMerge(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
    Layer.provideMerge(
      Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedNone }),
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), NodePath.join(input.home, input.statePrefix)),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
    Layer.provideMerge(Layer.succeed(HostProcess.Hostname, "usage-cache-test-host")),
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

const disabledOtherProviders = ["claudeAgent", "codex", "muse", "pi", "opencode", "cursor"].map(
  (driver) =>
    [
      ProviderInstanceId.make(driver),
      { driver: ProviderDriverKind.make(driver), enabled: false },
    ] as const,
);

const antigravityOutputTokens = (summary: UsageSummary) =>
  summary.buckets
    .filter((bucket) => bucket.provider === "antigravity")
    .reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);

const antigravitySources = (summary: UsageSummary) =>
  summary.sources.filter((source) => source.fingerprint.provider === "antigravity");

describe("antigravityUsageCache", () => {
  it.effect(
    "matches upstream readAntigravityUsage bit-for-bit across roots, symlinks, aliases, models, and errors",
    () =>
      Effect.gen(function* () {
        const base = yield* tempRoot;
        const rootA = NodePath.join(base, "root-a");
        const rootB = NodePath.join(base, "root-b");
        const missingRoot = NodePath.join(base, "missing-root");
        const outsideDb = NodePath.join(base, "outside.db");

        yield* Effect.promise(async () => {
          await seedSqlite(NodePath.join(rootA, "b-session.db"), (db) => {
            db.exec(
              "CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)",
            );
            db.prepare("INSERT INTO steps VALUES (?, ?)").run(
              0,
              stepBlob({
                modelId: 9101,
                inputTokens: 100,
                outputTokens: 15,
                responseId: "shared-resp",
                timestampSec: IN_WINDOW_SEC,
              }),
            );
            db.prepare("INSERT INTO steps VALUES (?, ?)").run(
              1,
              stepBlob({
                modelId: 1319,
                inputTokens: 50,
                outputTokens: 8,
                responseId: "old-resp",
                timestampSec: BEFORE_WINDOW_SEC,
              }),
            );
          });

          await seedSqlite(NodePath.join(rootA, "nested", "a-index.db"), (db) => {
            db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY)");
          });

          await NodeFSP.mkdir(NodePath.join(rootA, "nested"), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(rootA, "nested", "broken.db"), "not sqlite");

          await seedSqlite(outsideDb, (db) => {
            db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            db.prepare("INSERT INTO steps VALUES (?, ?)").run(
              0,
              stepBlob({ modelId: 246, inputTokens: 999, outputTokens: 999 }),
            );
          });
          // Symlinked DB and symlinked directory inside rootA must be ignored like upstream.
          await NodeFSP.symlink(outsideDb, NodePath.join(rootA, "link.db"));
          await NodeFSP.symlink(
            NodePath.join(rootA, "nested"),
            NodePath.join(rootA, "nested-link"),
          );

          await seedSqlite(NodePath.join(rootB, "z-evidence.db"), (db) => {
            db.exec(
              "CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)",
            );
            // Bridges alias with rootA's shared-resp and supplies higher token total + learned model name.
            db.prepare("INSERT INTO gen_metadata VALUES (?, ?)").run(
              0,
              generationBlob({
                modelId: 9101,
                modelName: "Gemini 9.5 Flash (High)",
                inputTokens: 140,
                outputTokens: 25,
                responseId: "shared-resp",
                providerId: "prov-1",
                timestampSec: IN_WINDOW_SEC,
              }),
            );
            // Standalone record in rootB.
            db.prepare("INSERT INTO steps VALUES (?, ?)").run(
              1,
              stepBlob({
                modelId: 1532,
                inputTokens: 30,
                outputTokens: 5,
                responseId: "rootb-only",
                timestampSec: IN_WINDOW_SEC + 60,
              }),
            );
          });
        });

        const roots = [rootA, rootB, missingRoot, rootA];
        const fastReader = makeFastAntigravityReader();
        const fastCache = makeAntigravityUsageCache();

        for (const sinceMs of [
          0,
          BEFORE_WINDOW_SEC * 1000 + 1,
          IN_WINDOW_SEC * 1000,
          (IN_WINDOW_SEC + 30) * 1000,
          (IN_WINDOW_SEC + 120) * 1000,
        ]) {
          const upstream = yield* readAntigravityUsage(roots, sinceMs);
          const fast = yield* fastReader.read(roots, sinceMs, fastCache);
          assert.deepStrictEqual(fast.files, upstream.files);
          assert.deepStrictEqual(fast.errors, upstream.errors);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "memoizes union-find and model resolution when fingerprints are unchanged and invalidates on WAL, add, or delete",
    () =>
      Effect.gen(function* () {
        const base = yield* tempRoot;
        const dbPath = NodePath.join(base, "a-usage.db");
        const evidencePath = NodePath.join(base, "z-evidence.db");

        const openWal = yield* Effect.promise(async () => {
          const db = new NodeSqlite.DatabaseSync(dbPath);
          db.exec("PRAGMA journal_mode = WAL");
          db.exec("PRAGMA wal_autocheckpoint = 0");
          db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
          db.prepare("INSERT INTO steps VALUES (?, ?)").run(
            0,
            stepBlob({
              modelId: 9201,
              inputTokens: 20,
              outputTokens: 10,
              responseId: "r-1",
              timestampSec: IN_WINDOW_SEC,
            }),
          );
          return db;
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => openWal.close()));

        const reader = makeFastAntigravityReader();
        const cache = new Map<string, CachedDatabase>();

        const first = yield* reader.read(base, 0, cache);
        assert.isFalse(first.memoized);
        assert.strictEqual(first.stats.cacheMisses, 1);
        assert.strictEqual(first.stats.cacheHits, 0);
        assert.strictEqual(first.files[0]?.records[0]?.model, "antigravity-model-9201");

        // Second scan with different sinceMs hits both DB cache and memoized union-find snapshot.
        const second = yield* reader.read(base, IN_WINDOW_SEC * 1000, cache);
        assert.isTrue(second.memoized);
        assert.strictEqual(second.stats.cacheMisses, 0);
        assert.strictEqual(second.stats.cacheHits, 1);
        assert.deepStrictEqual(second.files, first.files);

        // Adding a new DB with model evidence reads only the new DB and recomputes union-find.
        yield* Effect.promise(() =>
          seedSqlite(evidencePath, (db) => {
            db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
            db.prepare("INSERT INTO gen_metadata VALUES (?, ?)").run(
              0,
              generationBlob({ modelId: 9201, modelName: "Gemini 9.9 Pro (High)" }),
            );
          }),
        );
        const third = yield* reader.read(base, 0, cache);
        assert.isFalse(third.memoized);
        assert.strictEqual(third.stats.cacheHits, 1);
        assert.strictEqual(third.stats.cacheMisses, 1);
        assert.strictEqual(third.files[0]?.records[0]?.model, "gemini-9.9-pro-high");
        assert.strictEqual(third.files[0]?.records[0]?.rateModel, "gemini-9.9-pro");

        // Creating an empty 0-byte -wal sidecar (as read-only SQLite opens do) must stay a cache hit.
        yield* Effect.promise(() => NodeFSP.writeFile(`${evidencePath}-wal`, ""));
        const emptyWalScan = yield* reader.read(base, 0, cache);
        assert.isTrue(emptyWalScan.memoized);
        assert.strictEqual(emptyWalScan.stats.cacheHits, 2);
        assert.strictEqual(emptyWalScan.stats.cacheMisses, 0);
        yield* Effect.promise(() => NodeFSP.rm(`${evidencePath}-wal`, { force: true }));

        // Deleting the evidence DB prunes it from cache and reverts model resolution.
        yield* Effect.promise(() => NodeFSP.rm(evidencePath));
        const fourth = yield* reader.read(base, 0, cache);
        assert.isFalse(fourth.memoized);
        assert.strictEqual(cache.size, 1);
        assert.strictEqual(fourth.files[0]?.records[0]?.model, "antigravity-model-9201");

        // WAL-only write invalidates the DB fingerprint and picks up the new row.
        const statBefore = yield* Effect.promise(() => NodeFSP.stat(dbPath));
        openWal.prepare("INSERT INTO steps VALUES (?, ?)").run(
          1,
          stepBlob({
            modelId: 9201,
            inputTokens: 30,
            outputTokens: 12,
            responseId: "r-2",
            timestampSec: IN_WINDOW_SEC + 10,
          }),
        );
        const statAfter = yield* Effect.promise(() => NodeFSP.stat(dbPath));
        assert.strictEqual(statAfter.size, statBefore.size);
        assert.strictEqual(statAfter.mtimeMs, statBefore.mtimeMs);

        const fifth = yield* reader.read(base, 0, cache);
        assert.isFalse(fifth.memoized);
        assert.strictEqual(fifth.stats.cacheMisses, 1);
        assert.deepStrictEqual(
          fifth.files[0]?.records.map((record) => record.dedupeKey),
          ["antigravity:11:r-1", "antigravity:11:r-2"],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("round-trips disk cache losslessly and recovers cleanly from corrupt files", () => {
    const dbs = new Map<string, CachedDatabase>([
      [
        "/tmp/conv/a.db",
        {
          fingerprint: "100:1000:1000/-",
          data: {
            candidates: [
              {
                record: {
                  provider: "antigravity",
                  sessionId: "a",
                  timestampMs: 1_780_000_000_000,
                  model: "gemini-3-pro",
                  totals: {
                    uncachedInputTokens: 10,
                    cachedInputTokens: 20,
                    cacheCreationTokens: 3,
                    outputTokens: 40,
                    reasoningTokens: 5,
                  },
                  reportedCostUsd: null,
                  speed: "standard",
                  dedupeKey: "antigravity:11:r-1",
                },
                modelId: 1016,
                modelQuality: 4,
                keys: ["antigravity:11:r-1"],
                timestampQuality: 2,
              },
              {
                record: {
                  provider: "antigravity",
                  sessionId: "a",
                  timestampMs: 1_780_000_001_000,
                  model: "",
                  totals: {
                    uncachedInputTokens: 5,
                    cachedInputTokens: 0,
                    cacheCreationTokens: 0,
                    outputTokens: 2,
                    reasoningTokens: 0,
                  },
                  reportedCostUsd: null,
                  speed: "standard",
                  dedupeKey: "antigravity:a:step:1:0",
                },
                modelId: 9001,
                modelQuality: 0,
                keys: [],
                timestampQuality: 0,
              },
              {
                record: {
                  provider: "antigravity",
                  sessionId: "a",
                  timestampMs: 1_780_000_002_000,
                  model: "gemini-3.8-flash-high",
                  totals: {
                    uncachedInputTokens: 1,
                    cachedInputTokens: 2,
                    cacheCreationTokens: 0,
                    outputTokens: 3,
                    reasoningTokens: 1,
                  },
                  reportedCostUsd: null,
                  speed: "standard",
                  dedupeKey: "antigravity:11:r-2",
                },
                modelId: 1318,
                modelQuality: 4,
                keys: ["antigravity:11:r-2", "antigravity:12:p-2"],
                timestampQuality: 2,
              },
            ],
            models: new Map<number, string | null>([
              [1016, "gemini-3-pro"],
              [1319, null],
            ]),
          },
        },
      ],
      ["/tmp/conv/conversation_summaries.db", { fingerprint: "50:900:900/-", data: null }],
    ]);

    const snapshot = {
      scopeKey: '[[["antigravity",""]],[],"/home/u",""]',
      walkSignature: "abc123",
      scans: toCachedProviderScans([
        {
          dir: "/tmp/conv",
          status: "partial",
          message: "Some Antigravity history could not be read.",
          files: [
            {
              path: "/tmp/conv/a.db",
              records: [
                {
                  provider: "antigravity",
                  sessionId: "a",
                  timestampMs: 1_780_000_002_000,
                  model: "gemini-3.8-flash-high",
                  rateModel: "gemini-3.8-flash",
                  totals: {
                    uncachedInputTokens: 1,
                    cachedInputTokens: 2,
                    cacheCreationTokens: 0,
                    outputTokens: 3,
                    reasoningTokens: 1,
                  },
                  reportedCostUsd: null,
                  speed: "standard",
                  dedupeKey: "antigravity:11:r-2",
                },
              ],
            },
          ],
        },
        { dir: "/tmp/missing", status: "ok", files: null },
      ]),
    };

    const encoded = [...encodeAntigravityDiskCache(dbs, snapshot)].join("");
    const decoded = decodeAntigravityDiskCache(encoded);
    assert.deepStrictEqual(decoded.dbs, dbs);
    assert.deepStrictEqual(decoded.snapshot, snapshot);

    // Corrupt JSON and wrong version decode to empty cache without throwing.
    assert.strictEqual(decodeAntigravityDiskCache("{not json").dbs.size, 0);
    assert.isNull(decodeAntigravityDiskCache("{not json").snapshot);
    assert.strictEqual(
      decodeAntigravityDiskCache('{"version":999,"models":[],"sessions":[],"dbs":{}}').dbs.size,
      0,
    );

    // Corrupt snapshot drops only snapshot while keeping valid DB entries.
    const parsed = JSON.parse(encoded) as {
      dbs: Record<string, unknown>;
      snapshot: { s: unknown[] };
    };
    parsed.dbs["/tmp/conv/corrupt.db"] = { f: "1:1:1/-", d: { c: [["bad"]], m: [] } };
    parsed.snapshot.s = [{ d: 123 }];
    const partial = decodeAntigravityDiskCache(JSON.stringify(parsed));
    assert.strictEqual(partial.dbs.size, 2);
    assert.isNull(partial.snapshot);
  });

  it.effect(
    "persists disk cache across restarts, serves provisional reads with refreshing:true without disk walk, and respects instance scope",
    () =>
      Effect.gen(function* () {
        const home = yield* tempRoot;
        const dataDir = NodePath.join(home, "antigravity");
        const secondDataDir = NodePath.join(home, "antigravity-second");
        const sessionHomesRoot = NodePath.join(home, "session-homes");
        const statePrefix = "state-restart-test";
        const stateDir = NodePath.join(home, statePrefix, "userdata");

        const dbA = NodePath.join(dataDir, "conversations", "s1.db");
        const dbSession = NodePath.join(
          sessionHomesRoot,
          "session-alpha",
          "gemini",
          "antigravity-cli",
          "conversations",
          "s2.db",
        );
        const dbSecond = NodePath.join(secondDataDir, "conversations", "s3.db");

        yield* Effect.promise(async () => {
          await seedSqlite(dbA, (db) => {
            db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            db.prepare("INSERT INTO steps VALUES (?, ?)").run(
              0,
              stepBlob({
                modelId: 246,
                inputTokens: 100,
                outputTokens: 11,
                responseId: "s1-r1",
                timestampSec: IN_WINDOW_SEC,
              }),
            );
          });
          await seedSqlite(dbSession, (db) => {
            db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            db.prepare("INSERT INTO steps VALUES (?, ?)").run(
              0,
              stepBlob({
                modelId: 246,
                inputTokens: 50,
                outputTokens: 7,
                responseId: "s2-r1",
                timestampSec: IN_WINDOW_SEC,
              }),
            );
          });
          await seedSqlite(dbSecond, (db) => {
            db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            db.prepare("INSERT INTO steps VALUES (?, ?)").run(
              0,
              stepBlob({
                modelId: 246,
                inputTokens: 80,
                outputTokens: 19,
                responseId: "s3-r1",
                timestampSec: IN_WINDOW_SEC,
              }),
            );
          });
        });

        const baseSettings = {
          providerInstances: Object.fromEntries([
            instanceEntry("antigravity", "antigravity", "allowed"),
            ...disabledOtherProviders,
          ]),
        };
        const environment = {
          ANTIGRAVITY_DATA_DIR: dataDir,
          [USAGE_SESSION_HOMES_ENV]: sessionHomesRoot,
        };

        // 1. Cold start: cache is empty, so provisional falls back to a full live scan (no refreshing).
        const coldSummary = yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          return yield* service.readSummary({ ...WINDOW, provisional: true });
        }).pipe(
          Effect.scoped,
          Effect.provide(
            makeServiceLayer({ home, statePrefix, settings: baseSettings, environment }),
          ),
        );
        assert.strictEqual(antigravityOutputTokens(coldSummary), 18);
        assert.isTrue(
          antigravitySources(coldSummary).every((source) => source.refreshing !== true),
        );

        // Atomic disk cache file must exist in stateDir (outside providers/antigravity/).
        const cacheFilePath = NodePath.join(stateDir, ANTIGRAVITY_USAGE_CACHE_FILE_NAME);
        const persistedRaw = yield* Effect.promise(() => NodeFSP.readFile(cacheFilePath, "utf8"));
        const persisted = decodeAntigravityDiskCache(persistedRaw);
        assert.strictEqual(persisted.dbs.size, 2);
        assert.isNotNull(persisted.snapshot);

        // 2. Add a brand-new DB on disk after server stop; restarted provisional must return cached
        //    records with refreshing:true without walking disk.
        const dbNew = NodePath.join(dataDir, "conversations", "s-added.db");
        yield* Effect.promise(() =>
          seedSqlite(dbNew, (db) => {
            db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            db.prepare("INSERT INTO steps VALUES (?, ?)").run(
              0,
              stepBlob({
                modelId: 246,
                inputTokens: 200,
                outputTokens: 23,
                responseId: "s-added-r1",
                timestampSec: IN_WINDOW_SEC,
              }),
            );
          }),
        );

        const { restartedProvisional, restartedExact } = yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const restartedProvisional = yield* service.readSummary({
            ...WINDOW,
            provisional: true,
          });
          const restartedExact = yield* service.readSummary({
            ...WINDOW,
            awaitRefresh: true,
          });
          return { restartedProvisional, restartedExact };
        }).pipe(
          Effect.scoped,
          Effect.provide(
            makeServiceLayer({ home, statePrefix, settings: baseSettings, environment }),
          ),
        );

        assert.strictEqual(antigravityOutputTokens(restartedProvisional), 18);
        assert.isTrue(
          antigravitySources(restartedProvisional).some((source) => source.refreshing === true),
        );
        assert.strictEqual(antigravityOutputTokens(restartedExact), 41);
        assert.isTrue(
          antigravitySources(restartedExact).every((source) => source.refreshing !== true),
        );

        // 3. Changing instances/unreadInstanceIds invalidates the provisional scopeKey so provisional
        //    never returns stale records from another instance set.
        const twoInstanceSettings = {
          providerInstances: Object.fromEntries([
            instanceEntry("antigravity", "antigravity", "allowed"),
            instanceEntry("antigravity-two", "antigravity", "allowed", [
              { name: "ANTIGRAVITY_DATA_DIR", value: secondDataDir, sensitive: false },
            ]),
            ...disabledOtherProviders,
          ]),
        };
        const changedScopeSummary = yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          return yield* service.readSummary({ ...WINDOW, provisional: true });
        }).pipe(
          Effect.scoped,
          Effect.provide(
            makeServiceLayer({
              home,
              statePrefix,
              settings: twoInstanceSettings,
              environment,
            }),
          ),
        );
        assert.strictEqual(antigravityOutputTokens(changedScopeSummary), 60);
        assert.isTrue(
          antigravitySources(changedScopeSummary).every((source) => source.refreshing !== true),
        );

        // Denying all Antigravity instances returns zero Antigravity sources even on provisional.
        const deniedSettings = {
          providerInstances: Object.fromEntries([
            instanceEntry("antigravity", "antigravity", "denied"),
            ...disabledOtherProviders,
          ]),
        };
        const deniedSummary = yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          return yield* service.readSummary({ ...WINDOW, provisional: true });
        }).pipe(
          Effect.scoped,
          Effect.provide(
            makeServiceLayer({ home, statePrefix, settings: deniedSettings, environment }),
          ),
        );
        assert.strictEqual(antigravityOutputTokens(deniedSummary), 0);
        assert.strictEqual(antigravitySources(deniedSummary).length, 0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "serves provisional snapshot without touching disk even when the directory is removed after caching",
    () =>
      Effect.gen(function* () {
        const base = yield* tempRoot;
        const stateDir = NodePath.join(base, "state");
        const convDir = NodePath.join(base, "conv");
        const dbPath = NodePath.join(convDir, "only.db");

        yield* Effect.promise(() =>
          seedSqlite(dbPath, (db) => {
            db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            db.prepare("INSERT INTO steps VALUES (?, ?)").run(
              0,
              stepBlob({
                modelId: 246,
                inputTokens: 40,
                outputTokens: 9,
                responseId: "only-r1",
                timestampSec: IN_WINDOW_SEC,
              }),
            );
          }),
        );

        const instances = [
          {
            instanceId: ProviderInstanceId.make("antigravity"),
            config: undefined,
            environment: { ANTIGRAVITY_DATA_DIR: convDir },
            configured: true,
          },
        ] as const;

        // First store populates and flushes cache to disk on scope exit.
        yield* Effect.gen(function* () {
          const store = yield* makeAntigravityUsageCacheStore(stateDir);
          const full = yield* store.scanFull({
            instances,
            unreadInstanceIds: [],
            conversationDirs: [convDir],
            sessionHomeDirs: new Map(),
            windowStartMs: 0,
          });
          assert.strictEqual(full[0]?.files?.[0]?.records.length, 1);
        }).pipe(Effect.scoped);

        // Remove the entire conversations directory before creating the restarted store.
        yield* Effect.promise(() => NodeFSP.rm(convDir, { recursive: true, force: true }));

        yield* Effect.gen(function* () {
          const store = yield* makeAntigravityUsageCacheStore(stateDir);
          const provisional = yield* store
            .tryProvisionalScan({
              instances,
              unreadInstanceIds: [],
              windowStartMs: 0,
            })
            .pipe(Effect.provideService(AntigravityUsageProvisional, true));
          assert.isNotNull(provisional);
          assert.isTrue(provisional?.[0]?.refreshing);
          assert.strictEqual(provisional?.[0]?.files?.[0]?.records.length, 1);
          assert.strictEqual(provisional?.[0]?.files?.[0]?.records[0]?.totals.outputTokens, 9);

          // Non-provisional full scan sees the removed directory and persists the cleared cache.
          const afterDelete = yield* store.scanFull({
            instances,
            unreadInstanceIds: [],
            conversationDirs: [convDir],
            sessionHomeDirs: new Map(),
            windowStartMs: 0,
          });
          assert.isNull(afterDelete[0]?.files);
        }).pipe(Effect.scoped);

        // After the cleared cache persisted, a new store falls back (null) on provisional.
        yield* Effect.gen(function* () {
          const store = yield* makeAntigravityUsageCacheStore(stateDir);
          const provisional = yield* store
            .tryProvisionalScan({
              instances,
              unreadInstanceIds: [],
              windowStartMs: 0,
            })
            .pipe(Effect.provideService(AntigravityUsageProvisional, true));
          assert.isNull(provisional);
        }).pipe(Effect.scoped);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.HomeDirectory, "/tmp"),
            Layer.succeed(HostProcess.Environment, {}),
          ),
        ),
      ),
  );
});
