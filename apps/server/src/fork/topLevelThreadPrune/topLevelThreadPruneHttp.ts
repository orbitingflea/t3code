import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import { API_MAX_BODY_BYTES } from "../../http.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectionMaintenance from "../../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStoreV2 from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import {
  verifiedPruneTargetsFromRecord,
  VerifiedPruneTargetsRecordSchema,
} from "../workerThreadPrune/verifiedPruneTargets.ts";
import {
  DEFAULT_TOP_LEVEL_THREAD_IDLE_DAYS,
  executeTopLevelThreadPrune,
  planTopLevelThreadPrune,
  type TopLevelThreadPrunePlan,
  type TopLevelThreadPruneResult,
} from "./topLevelThreadPrune.ts";

export const PRUNE_THREADS_HTTP_PATH = "/api/fork/prune-threads" as const;
export const PRUNE_THREADS_VERIFIED_HTTP_PATH = "/api/fork/prune-threads/verified" as const;

const NO_STORE = { "cache-control": "no-store" } as const;
const RECLAIM_BUDGET_NANOS = Duration.toNanosUnsafe(Duration.minutes(4));

export const PruneTopLevelThreadsHttpRequest = Schema.Struct({
  idleDays: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  includePinned: Schema.optional(Schema.Boolean),
  dryRun: Schema.optional(Schema.Boolean),
  verifiedTargets: Schema.optional(VerifiedPruneTargetsRecordSchema),
});
export type PruneTopLevelThreadsHttpRequest = typeof PruneTopLevelThreadsHttpRequest.Type;

const PruneTopLevelThreadsVerifiedHttpRequest = Schema.Struct({
  idleDays: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  includePinned: Schema.optional(Schema.Boolean),
  dryRun: Schema.optional(Schema.Boolean),
  verifiedTargets: VerifiedPruneTargetsRecordSchema,
});

export const PruneTopLevelThreadsPlanSummary = Schema.Struct({
  now: Schema.String,
  idleDays: Schema.Int,
  includePinned: Schema.Boolean,
  topLevelThreadCount: Schema.Int,
  keptThreadCount: Schema.Int,
  candidateThreadCount: Schema.Int,
  cascadedChildCount: Schema.Int,
  rows: Schema.Record(Schema.String, Schema.Int),
  rowBytes: Schema.Number,
});

export const PruneTopLevelThreadsReclaimSummary = Schema.Struct({
  incrementalVacuum: Schema.Boolean,
  reclaimedPages: Schema.Int,
  reclaimedBytes: Schema.Number,
  remainingFreelistPages: Schema.Int,
  checkpointed: Schema.Boolean,
});

export const PruneTopLevelThreadsResultSummary = Schema.Struct({
  prunedThreadCount: Schema.Int,
  cascadedChildCount: Schema.Int,
  skippedThreadCount: Schema.Int,
  purgedRowCount: Schema.Int,
  rows: Schema.Record(Schema.String, Schema.Int),
  usedBytesBefore: Schema.Number,
  usedBytesAfter: Schema.Number,
  fileBytesBefore: Schema.NullOr(Schema.Number),
  fileBytesAfter: Schema.NullOr(Schema.Number),
  reclaim: PruneTopLevelThreadsReclaimSummary,
});

export const PruneTopLevelThreadsHttpResponse = Schema.Struct({
  mode: Schema.Literals(["dry-run", "pruned"]),
  plan: PruneTopLevelThreadsPlanSummary,
  result: Schema.optional(PruneTopLevelThreadsResultSummary),
});
export type PruneTopLevelThreadsHttpResponse = typeof PruneTopLevelThreadsHttpResponse.Type;

class PruneThreadsHttpError extends Schema.TaggedError<PruneThreadsHttpError>()(
  "PruneThreadsHttpError",
  {
    status: Schema.Literals([400, 401, 403, 500]),
    code: Schema.String,
    message: Schema.String,
  },
) {
  [HttpServerRespondable.symbol]() {
    return Effect.succeed(
      HttpServerResponse.jsonUnsafe(
        { error: this.code, message: this.message },
        { status: this.status, headers: NO_STORE },
      ),
    );
  }
}

const httpError = (status: 400 | 401 | 403 | 500, code: string, message: string) =>
  Effect.fail(new PruneThreadsHttpError({ status, code, message }));

const decodeRequestBody = Schema.decodeUnknownEffect(PruneTopLevelThreadsHttpRequest);
const decodeVerifiedRequestBody = Schema.decodeUnknownEffect(
  PruneTopLevelThreadsVerifiedHttpRequest,
);

const serializePlan = (
  plan: TopLevelThreadPrunePlan,
): typeof PruneTopLevelThreadsPlanSummary.Type => ({
  now: DateTime.formatIso(plan.now),
  idleDays: plan.idleDays,
  includePinned: plan.includePinned,
  topLevelThreadCount: plan.topLevelThreadCount,
  keptThreadCount: plan.keptThreadCount,
  candidateThreadCount: plan.threadIds.length,
  cascadedChildCount: plan.cascadedChildCount,
  rows: { ...plan.rows },
  rowBytes: plan.rowBytes,
});

const serializeResult = (
  result: TopLevelThreadPruneResult,
): typeof PruneTopLevelThreadsResultSummary.Type => ({
  prunedThreadCount: result.prunedThreadCount,
  cascadedChildCount: result.cascadedChildCount,
  skippedThreadCount: result.skippedThreadCount,
  purgedRowCount: result.purgedRowCount,
  rows: { ...result.rows },
  usedBytesBefore: result.usedBytesBefore,
  usedBytesAfter: result.usedBytesAfter,
  fileBytesBefore: result.fileBytesBefore,
  fileBytesAfter: result.fileBytesAfter,
  reclaim: { ...result.reclaim },
});

const authenticateRequest = Effect.fnUntraced(function* (
  serverAuth: EnvironmentAuth.EnvironmentAuth["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      httpError(
        401,
        "auth_invalid",
        `Authentication required (${EnvironmentAuth.serverAuthCredentialReason(error)}).`,
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      httpError(500, "internal_error", String(error)),
    ),
  );
  if (!session.scopes.includes(AuthEnvironmentMaintainScope)) {
    return yield* httpError(
      403,
      "scope_required",
      `Missing required scope: ${AuthEnvironmentMaintainScope}.`,
    );
  }
  if (!session.scopes.includes(AuthOrchestrationOperateScope)) {
    return yield* httpError(
      403,
      "scope_required",
      `Missing required scope: ${AuthOrchestrationOperateScope}.`,
    );
  }
  return session;
});

const readJsonBody = Effect.fn("TopLevelThreadPruneHttp.readJsonBody")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const contentLength = request.headers["content-length"];
  if (contentLength !== undefined && Number(contentLength) > API_MAX_BODY_BYTES) {
    return yield* httpError(
      400,
      "invalid_request",
      "Request body exceeds the maximum allowed size.",
    );
  }
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
    Effect.tapError((cause) =>
      Effect.logDebug("Rejected invalid prune-threads JSON body", { cause }),
    ),
    Effect.mapError(
      () =>
        new PruneThreadsHttpError({
          status: 400,
          code: "invalid_request",
          message: "Request body must be valid JSON.",
        }),
    ),
  );
});

export const makeLayer = (options?: { readonly waitForCleanupEffects?: boolean }) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const pruneLock = yield* Semaphore.make(1);
      const sql = yield* SqlClient.SqlClient;
      const eventSink = yield* EventSink.EventSinkV2;
      const projectionStore = yield* ProjectionStoreV2.ProjectionStoreV2;
      const projectionMaintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;

      const handlePruneRequest = Effect.fn("TopLevelThreadPruneHttp.handleRequest")(
        function* (
          decodeBody: (
            rawBody: unknown,
          ) => Effect.Effect<PruneTopLevelThreadsHttpRequest, Schema.SchemaError>,
        ) {
          const reclaimDeadlineNanos = (yield* Clock.monotonicTimeNanos) + RECLAIM_BUDGET_NANOS;
          yield* authenticateRequest(serverAuth);
          const rawBody = yield* readJsonBody();
          const body = yield* decodeBody(rawBody).pipe(
            Effect.mapError(
              (error) =>
                new PruneThreadsHttpError({
                  status: 400,
                  code: "invalid_request",
                  message: String(error),
                }),
            ),
          );
          const idleDays = body.idleDays ?? DEFAULT_TOP_LEVEL_THREAD_IDLE_DAYS;
          const includePinned = body.includePinned ?? false;
          const dryRun = body.dryRun ?? false;
          const verifiedTargets =
            body.verifiedTargets === undefined
              ? undefined
              : verifiedPruneTargetsFromRecord(body.verifiedTargets);
          const planOptions = {
            idleDays,
            includePinned,
            ...(verifiedTargets === undefined ? {} : { verifiedTargets }),
          };

          if (dryRun) {
            const plan = yield* planTopLevelThreadPrune(planOptions).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.catch((cause) => httpError(500, "prune_plan_failed", String(cause))),
            );
            const payload: PruneTopLevelThreadsHttpResponse = {
              mode: "dry-run",
              plan: serializePlan(plan),
            };
            return HttpServerResponse.jsonUnsafe(payload, { status: 200, headers: NO_STORE });
          }

          const { plan, result } = yield* pruneLock
            .withPermit(
              Effect.gen(function* () {
                const plan = yield* planTopLevelThreadPrune(planOptions).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                );
                const result = yield* executeTopLevelThreadPrune(plan, {
                  sql,
                  eventSink,
                  projectionStore,
                  projectionMaintenance,
                  idAllocator,
                  threadCommands,
                  mode: "online",
                  reclaimDeadlineNanos,
                  dbPath: config.dbPath,
                  ...(options?.waitForCleanupEffects === undefined
                    ? {}
                    : { waitForCleanupEffects: options.waitForCleanupEffects }),
                }).pipe(Effect.provideService(FileSystem.FileSystem, fs));
                return { plan, result };
              }),
            )
            .pipe(Effect.catch((cause) => httpError(500, "prune_execute_failed", String(cause))));

          const payload: PruneTopLevelThreadsHttpResponse = {
            mode: "pruned",
            plan: serializePlan(plan),
            result: serializeResult(result),
          };
          return HttpServerResponse.jsonUnsafe(payload, { status: 200, headers: NO_STORE });
        },
        Effect.catchTags({
          PruneThreadsHttpError: HttpServerRespondable.toResponse,
        }),
      );

      return Layer.mergeAll(
        HttpRouter.add("POST", PRUNE_THREADS_HTTP_PATH, handlePruneRequest(decodeRequestBody)),
        HttpRouter.add(
          "POST",
          PRUNE_THREADS_VERIFIED_HTTP_PATH,
          handlePruneRequest(decodeVerifiedRequestBody),
        ),
      );
    }),
  );

export const layer = makeLayer();
