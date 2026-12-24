import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "../../cli/config.ts";
import * as ServerConfig from "../../config.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { DatabaseMissingError } from "../../persistence/DatabaseMaintenance.ts";
import { holdServerOwnershipLock, isServerOwnershipHeld } from "../../serverOwnership.ts";
import {
  clearPersistedServerRuntimeState,
  readLiveServerRuntimeState,
  readPersistedServerRuntimeState,
} from "../../serverRuntimeState.ts";
import {
  readVerifiedPruneTargetsOption,
  verifiedPruneTargetsToRecord,
  verifiedTargetsFlag,
  type VerifiedPruneTargets,
} from "../workerThreadPrune/verifiedPruneTargets.ts";
import {
  DEFAULT_TOP_LEVEL_THREAD_IDLE_DAYS,
  executeTopLevelThreadPrune,
  planTopLevelThreadPrune,
  TOP_LEVEL_CONTENT_TABLES,
  type TopLevelThreadPrunePlan,
  type TopLevelThreadPruneResult,
} from "./topLevelThreadPrune.ts";
import {
  PRUNE_THREADS_HTTP_PATH,
  PRUNE_THREADS_VERIFIED_HTTP_PATH,
  PruneTopLevelThreadsHttpResponse,
} from "./topLevelThreadPruneHttp.ts";

const IdleDaysSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const LIVE_SERVER_SESSION_TTL = Duration.minutes(20);
const LIVE_SERVER_REQUEST_TIMEOUT = Duration.minutes(15);

export class TopLevelThreadPruneLiveServerError extends Schema.TaggedError<TopLevelThreadPruneLiveServerError>()(
  "TopLevelThreadPruneLiveServerError",
  {
    reason: Schema.Literals([
      "live_server_required",
      "unsupported_live_server",
      "live_server_request_failed",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const formatMiB = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(1)} MiB`;

const formatContentRows = (rows: Readonly<Record<string, number>>) =>
  TOP_LEVEL_CONTENT_TABLES.filter((table) => (rows[table] ?? 0) > 0)
    .map((table) => `  ${table}: ${rows[table] ?? 0}`)
    .join("\n");

const decodeHttpResponse = Schema.decodeUnknownEffect(PruneTopLevelThreadsHttpResponse);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const formatPlanSummaryText = (plan: {
  readonly idleDays: number;
  readonly topLevelThreadCount: number;
  readonly keptThreadCount: number;
  readonly candidateThreadCount: number;
  readonly cascadedChildCount: number;
  readonly rows: Readonly<Record<string, number>>;
  readonly rowBytes: number;
}) => {
  const rowLines = formatContentRows(plan.rows);
  const cascadeNote =
    plan.cascadedChildCount > 0 ? ` (plus ${plan.cascadedChildCount} cascaded child threads)` : "";
  return [
    `Top-level threads idle ${plan.idleDays} days eligible for removal: ${plan.candidateThreadCount} of ${plan.topLevelThreadCount} top-level threads${cascadeNote}; ${plan.keptThreadCount} more kept for active runs, holds, recovery, schedules, PR watches, or active children/forks.`,
    ...(rowLines.length > 0 ? [rowLines] : []),
    `Row data: ${formatMiB(plan.rowBytes)}; indexes free more.`,
  ].join("\n");
};

const formatResultSummaryText = (result: {
  readonly prunedThreadCount: number;
  readonly cascadedChildCount: number;
  readonly skippedThreadCount: number;
  readonly purgedRowCount: number;
  readonly rows: Readonly<Record<string, number>>;
  readonly usedBytesBefore: number;
  readonly usedBytesAfter: number;
  readonly fileBytesBefore: number | null;
  readonly fileBytesAfter: number | null;
  readonly reclaim: {
    readonly incrementalVacuum: boolean;
    readonly reclaimedPages: number;
    readonly reclaimedBytes: number;
    readonly remainingFreelistPages: number;
    readonly checkpointed: boolean;
  };
}) => {
  const rowLines = formatContentRows(result.rows);
  const cascadeNote =
    result.cascadedChildCount > 0 ? ` and ${result.cascadedChildCount} cascaded child threads` : "";
  const skipNote =
    result.skippedThreadCount > 0
      ? `; kept ${result.skippedThreadCount} that became active or protected`
      : "";
  const fileLine =
    result.fileBytesBefore !== null && result.fileBytesAfter !== null
      ? ` Database file: ${formatMiB(result.fileBytesBefore)} -> ${formatMiB(result.fileBytesAfter)}.`
      : "";
  const reclaimLine = result.reclaim.incrementalVacuum
    ? `Reclaimed ${result.reclaim.reclaimedPages} pages (${formatMiB(result.reclaim.reclaimedBytes)})${
        result.reclaim.remainingFreelistPages > 0
          ? `; ${result.reclaim.remainingFreelistPages} free pages remain`
          : ""
      }${result.reclaim.checkpointed ? " and checkpointed WAL." : "."}`
    : "Later writes reuse the freed pages; run `t3 doctor` while the server is stopped to enable incremental shrinking and reclaim database space.";
  return [
    `Removed ${result.prunedThreadCount} top-level threads${cascadeNote}${skipNote} (${result.purgedRowCount} content rows purged).`,
    ...(rowLines.length > 0 ? [rowLines] : []),
    `Used space: ${formatMiB(result.usedBytesBefore)} -> ${formatMiB(result.usedBytesAfter)}.${fileLine} ${reclaimLine}`,
  ].join("\n");
};

const callLiveServerPrune = Effect.fn("TopLevelThreadPrune.callLiveServer")(function* (input: {
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly idleDays: number;
  readonly includePinned: boolean;
  readonly dryRun: boolean;
  readonly json: boolean;
  readonly verifiedTargets?: VerifiedPruneTargets;
}) {
  if (!isServerOwnershipHeld(input.config.serverRuntimeStatePath)) {
    return yield* new TopLevelThreadPruneLiveServerError({
      reason: "live_server_required",
      detail: `No live T3 Code server is running for ${input.config.serverRuntimeStatePath}. Start or restart the server, or omit --require-live-server for an offline prune.`,
    });
  }
  const state = yield* readLiveServerRuntimeState(input.config.serverRuntimeStatePath);
  if (Option.isNone(state)) {
    return yield* new TopLevelThreadPruneLiveServerError({
      reason: "live_server_required",
      detail: `No live T3 Code server is running for ${input.config.serverRuntimeStatePath}. Start or restart the server, or omit --require-live-server for an offline prune.`,
    });
  }
  const origin = state.value.origin;
  const minimumLogLevel = input.json ? "Error" : input.config.logLevel;
  const httpPath =
    input.verifiedTargets === undefined
      ? PRUNE_THREADS_HTTP_PATH
      : PRUNE_THREADS_VERIFIED_HTTP_PATH;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const issued = yield* Effect.acquireRelease(
        auth.issueSession({
          scopes: [AuthEnvironmentMaintainScope, AuthOrchestrationOperateScope],
          subject: "cli",
          label: "t3 prune-threads cli",
          ttl: LIVE_SERVER_SESSION_TTL,
        }),
        ({ sessionId }) => auth.revokeSession(sessionId).pipe(Effect.ignore({ log: true })),
      );
      const httpClient = yield* HttpClient.HttpClient;
      const request = HttpClientRequest.post(new URL(httpPath, origin).href).pipe(
        HttpClientRequest.bearerToken(issued.token),
        HttpClientRequest.bodyJsonUnsafe({
          idleDays: input.idleDays,
          includePinned: input.includePinned,
          dryRun: input.dryRun,
          ...(input.verifiedTargets === undefined
            ? {}
            : { verifiedTargets: verifiedPruneTargetsToRecord(input.verifiedTargets) }),
        }),
      );
      const response = yield* httpClient.execute(request).pipe(
        Effect.timeout(LIVE_SERVER_REQUEST_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new TopLevelThreadPruneLiveServerError({
              reason: "live_server_request_failed",
              detail: `Could not complete prune request against running T3 Code server at ${origin}: ${String(cause)}`,
            }),
        ),
      );
      if (response.status === 404) {
        return yield* new TopLevelThreadPruneLiveServerError({
          reason: "unsupported_live_server",
          detail:
            input.verifiedTargets === undefined
              ? `The running T3 Code server at ${origin} does not support top-level thread pruning (${httpPath}). Restart the server on the current build before pruning.`
              : `The running T3 Code server at ${origin} does not support verified-target top-level thread pruning (${httpPath}). Restart the server on the current build before pruning.`,
        });
      }
      if (response.status < 200 || response.status >= 300) {
        const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        return yield* new TopLevelThreadPruneLiveServerError({
          reason: "live_server_request_failed",
          detail: `Running T3 Code server returned HTTP ${response.status} from ${httpPath}${text ? `: ${text}` : "."}`,
        });
      }
      const rawJson = yield* response.json.pipe(
        Effect.mapError(
          (cause) =>
            new TopLevelThreadPruneLiveServerError({
              reason: "live_server_request_failed",
              detail: `Running T3 Code server returned invalid JSON from ${httpPath}: ${String(cause)}`,
            }),
        ),
      );
      return yield* decodeHttpResponse(rawJson).pipe(
        Effect.mapError(
          (cause) =>
            new TopLevelThreadPruneLiveServerError({
              reason: "live_server_request_failed",
              detail: `Running T3 Code server returned an unexpected response from ${httpPath}: ${String(cause)}`,
            }),
        ),
      );
    }),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        FetchHttpClient.layer,
        EnvironmentAuth.layerRuntime.pipe(
          Layer.provide(ServerConfig.layer(input.config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
        ),
      ),
    ),
  );
});

const runOfflinePrune = Effect.fn("TopLevelThreadPrune.runOffline")(function* (input: {
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly idleDays: number;
  readonly includePinned: boolean;
  readonly verifiedTargets?: VerifiedPruneTargets;
}) {
  const layerSqlite = NodeSqliteClient.layer({ filename: input.config.dbPath });
  const layerStores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provideMerge(layerSqlite),
  );
  const layerOffline = Layer.mergeAll(
    EventSink.layer,
    ProjectionMaintenance.layer,
    IdAllocator.layer,
  ).pipe(Layer.provideMerge(layerStores));

  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000`;
    const plan: TopLevelThreadPrunePlan = yield* planTopLevelThreadPrune({
      idleDays: input.idleDays,
      includePinned: input.includePinned,
      ...(input.verifiedTargets === undefined ? {} : { verifiedTargets: input.verifiedTargets }),
    });
    if (plan.threadIds.length === 0) {
      return { plan, result: null as TopLevelThreadPruneResult | null };
    }
    const eventSink = yield* EventSink.EventSinkV2;
    const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
    const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const result = yield* executeTopLevelThreadPrune(plan, {
      sql,
      eventSink,
      projectionStore,
      projectionMaintenance,
      idAllocator,
      mode: "offline",
      dbPath: input.config.dbPath,
      attachmentsDir: input.config.attachmentsDir,
    });
    return { plan, result };
  }).pipe(Effect.provide(layerOffline));
});

export const runPruneThreads = Effect.fn("runPruneThreads")(function* (options: {
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly dryRun: boolean;
  readonly idleDays: number;
  readonly includePinned: boolean;
  readonly requireLiveServer: boolean;
  readonly json: boolean;
  readonly verifiedTargets?: VerifiedPruneTargets;
}) {
  const verifiedOption =
    options.verifiedTargets === undefined ? {} : { verifiedTargets: options.verifiedTargets };
  if (options.dryRun) {
    const plan = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      return yield* planTopLevelThreadPrune({
        idleDays: options.idleDays,
        includePinned: options.includePinned,
        ...verifiedOption,
      });
    }).pipe(
      Effect.provide(
        NodeSqliteClient.layer({
          filename: options.config.dbPath,
          readonly: true,
        }),
      ),
    );
    const planSummary = {
      now: DateTime.formatIso(plan.now),
      idleDays: plan.idleDays,
      includePinned: plan.includePinned,
      topLevelThreadCount: plan.topLevelThreadCount,
      keptThreadCount: plan.keptThreadCount,
      candidateThreadCount: plan.threadIds.length,
      cascadedChildCount: plan.cascadedChildCount,
      rows: { ...plan.rows },
      rowBytes: plan.rowBytes,
    };
    if (options.json) {
      yield* Console.log(encodeJson({ mode: "dry-run", plan: planSummary }));
    } else {
      yield* Console.log(formatPlanSummaryText(planSummary));
      yield* Console.log("Dry run: nothing changed.");
    }
    return;
  }

  if (options.requireLiveServer) {
    const response = yield* callLiveServerPrune({
      config: options.config,
      idleDays: options.idleDays,
      includePinned: options.includePinned,
      dryRun: false,
      json: options.json,
      ...verifiedOption,
    });
    if (options.json) {
      yield* Console.log(encodeJson(response));
    } else {
      yield* Console.log(formatPlanSummaryText(response.plan));
      if (response.result === undefined || response.plan.candidateThreadCount === 0) {
        yield* Console.log("Nothing to remove.");
      } else {
        yield* Console.log(formatResultSummaryText(response.result));
      }
    }
    return;
  }

  // Acquire the exclusive offline server lock first: if acquired, no server can start mid-prune;
  // if busy, delegate to the running server over HTTP so live UI clients update immediately.
  yield* Effect.scoped(
    Effect.gen(function* () {
      const acquiredOffline = yield* holdServerOwnershipLock(
        options.config.serverRuntimeStatePath,
      ).pipe(
        Effect.as(true),
        Effect.catchTags({
          ServerAlreadyRunningError: () => Effect.succeed(false),
        }),
      );
      if (!acquiredOffline) {
        const response = yield* callLiveServerPrune({
          config: options.config,
          idleDays: options.idleDays,
          includePinned: options.includePinned,
          dryRun: false,
          json: options.json,
          ...verifiedOption,
        });
        if (options.json) {
          yield* Console.log(encodeJson(response));
        } else {
          yield* Console.log(formatPlanSummaryText(response.plan));
          if (response.result === undefined || response.plan.candidateThreadCount === 0) {
            yield* Console.log("Nothing to remove.");
          } else {
            yield* Console.log(formatResultSummaryText(response.result));
          }
        }
        return;
      }

      const previous = yield* readPersistedServerRuntimeState(
        options.config.serverRuntimeStatePath,
      );
      if (Option.isSome(previous) && previous.value.ownerId !== undefined) {
        yield* clearPersistedServerRuntimeState(options.config.serverRuntimeStatePath);
      }

      const { plan, result } = yield* runOfflinePrune({
        config: options.config,
        idleDays: options.idleDays,
        includePinned: options.includePinned,
        ...verifiedOption,
      });
      const planSummary = {
        now: DateTime.formatIso(plan.now),
        idleDays: plan.idleDays,
        includePinned: plan.includePinned,
        topLevelThreadCount: plan.topLevelThreadCount,
        keptThreadCount: plan.keptThreadCount,
        candidateThreadCount: plan.threadIds.length,
        cascadedChildCount: plan.cascadedChildCount,
        rows: { ...plan.rows },
        rowBytes: plan.rowBytes,
      };
      if (options.json) {
        yield* Console.log(
          encodeJson({
            mode: "pruned",
            plan: planSummary,
            ...(result === null ? {} : { result }),
          }),
        );
      } else {
        yield* Console.log(formatPlanSummaryText(planSummary));
        if (result === null) {
          yield* Console.log("Nothing to remove.");
        } else {
          yield* Console.log(formatResultSummaryText(result));
        }
      }
    }),
  );
});

export const pruneThreadsCommand = Command.make("prune-threads", {
  ...projectLocationFlags,
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Report what would be removed without changing anything."),
    Flag.withDefault(false),
  ),
  idleDays: Flag.Int("idle-days").pipe(
    Flag.withSchema(IdleDaysSchema),
    Flag.withDescription(
      `Minimum idle days before a top-level thread is eligible for removal (default ${DEFAULT_TOP_LEVEL_THREAD_IDLE_DAYS}, minimum 1).`,
    ),
    Flag.withDefault(DEFAULT_TOP_LEVEL_THREAD_IDLE_DAYS),
  ),
  includePinned: Flag.Boolean("include-pinned").pipe(
    Flag.withDescription("Also prune idle pinned threads instead of holding them."),
    Flag.withDefault(false),
  ),
  requireLiveServer: Flag.Boolean("require-live-server").pipe(
    Flag.withDescription(
      "Require a live T3 Code server holding the state directory lock; abort loudly instead of pruning offline.",
    ),
    Flag.withDefault(false),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print machine-readable JSON output."),
    Flag.withDefault(false),
  ),
  verifiedTargetsFile: verifiedTargetsFlag,
}).pipe(
  Command.withDescription(
    `Remove top-level threads idle for --idle-days (default ${DEFAULT_TOP_LEVEL_THREAD_IDLE_DAYS}) from the T3 UI, clear their content tables, and reclaim database space. Preserves threads with active runs, recovery work, holds, schedules, PR watches, pins (unless --include-pinned), or active children/forks.`,
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, { quietLogs: flags.json });
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(config.dbPath))) {
        return yield* new DatabaseMissingError({ path: config.dbPath });
      }
      const verifiedTargets = yield* readVerifiedPruneTargetsOption(flags.verifiedTargetsFile);
      yield* runPruneThreads({
        config,
        dryRun: flags.dryRun,
        idleDays: flags.idleDays,
        includePinned: flags.includePinned,
        requireLiveServer: flags.requireLiveServer,
        json: flags.json,
        ...(verifiedTargets === undefined ? {} : { verifiedTargets }),
      });
    }),
  ),
);
