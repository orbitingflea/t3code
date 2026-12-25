import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  isListedThreadLineage,
  isOlderSettledThreadShell,
  OrchestrationV2ShellHttpSnapshot,
  type OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadBoundedSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { dedupeHistoryPageBodies } from "@t3tools/shared/orchestrationV2DedupedBodies";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as SqlClient from "effect/sql/SqlClient";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import { matchesIfNoneMatch } from "../httpConditional.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import {
  buildBoundedThreadProjection,
  decodeThreadHistoryCursor,
  InvalidThreadHistoryCursorError,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
  THREAD_HISTORY_PAGE_POLICY,
  OLDER_THREAD_USER_TURN_LIMIT,
  type DeferredWorkMode,
} from "./threadHistoryPaging.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProjectStore from "./ProjectStore.ts";
import {
  loadShellUnlessResumable,
  loadSubscriberShellSnapshot,
  projectIdentitiesDigest,
} from "./ShellStream.ts";
import { encodeThreadSnapshotBody } from "./threadSnapshotBody.ts";
import { boundedSnapshotResponseFields } from "./ThreadStream.ts";
import { compactHistoryPageForWire, projectThreadProjectionForWire } from "./WireProjection.ts";

const isInvalidThreadHistoryCursorError = Schema.is(InvalidThreadHistoryCursorError);

const isThreadTranscriptTooLargeError = Schema.is(
  ThreadManagementService.ThreadTranscriptTooLargeError,
);

const encodeShellHttpSnapshotJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot)),
);

const encodeBoundedThreadSnapshotJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot)),
);

const SHELL_CACHE_MAX_ENTRIES = 8;
const SHELL_CACHE_ENTRY_MAX_BYTES = 8 * 1024 * 1024;
const SHELL_CACHE_MAX_AGE_MS = 30_000;
const BOUNDED_ETAG_CACHE_MAX_ENTRIES = 512;

interface ShellSnapshotOptions {
  readonly omitIdleSubagents: boolean;
  readonly omitOlderSettled: boolean;
  readonly compactShell: boolean;
  readonly compactIds: boolean;
}

interface CachedShellSnapshot {
  readonly key: string;
  readonly snapshotSequence: number;
  readonly projectIdentities: string;
  readonly projects: ReadonlyArray<Pick<OrchestrationProjectShell, "id" | "workspaceRoot">>;
  readonly cachedAtMs: number;
  readonly validUntilMs: number;
  readonly json: string;
  readonly jsonBytes: number;
  readonly etag: string;
}

type InFlightShellResult<E> =
  | { readonly _tag: "ok"; readonly entry: CachedShellSnapshot }
  | { readonly _tag: "err"; readonly cause: Cause.Cause<E> }
  | { readonly _tag: "retry" };

interface BoundedStamp {
  readonly active: boolean;
  readonly agentSequence: number;
  readonly itemCount: number;
  readonly expiredOutputMark: number;
  readonly applicationSequence: number;
}

interface CachedBoundedEtag extends BoundedStamp {
  readonly etag: string;
  readonly isRunFork: boolean;
}

const flagsKey = (flags: ReadonlyArray<boolean>) => flags.map((v) => (v ? "1" : "0")).join("");

const putLru = <K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number) => {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
};

const notModifiedResponse = (etag: string) =>
  HttpServerResponse.empty({
    status: 304,
    headers: { etag, "cache-control": "private, no-cache", vary: "Accept-Encoding" },
  });

function shellSnapshotValidUntilMs(
  snapshot: OrchestrationV2ShellSnapshot,
  omitOlderSettled: boolean,
  builtAtMs: number,
): number {
  if (!omitOlderSettled || snapshot.olderSettled === undefined) return Number.POSITIVE_INFINITY;
  const hasSettled = snapshot.threads.some(
    (row) =>
      isListedThreadLineage(row.lineage) &&
      row.settledOverride === "settled" &&
      row.settledAt !== null,
  );
  // With no settled threads, `olderSettled.before` equals `now`, so do not cache across timestamps.
  if (!hasSettled) return builtAtMs;
  const beforeMs = Date.parse(snapshot.olderSettled.before);
  let validUntilMs = Number.POSITIVE_INFINITY;
  for (const row of snapshot.threads) {
    if (isOlderSettledThreadShell(row, beforeMs) && row.snoozedUntil != null) {
      const snoozeMs = DateTime.toEpochMillis(row.snoozedUntil);
      if (snoozeMs > builtAtMs && snoozeMs < validUntilMs) validUntilMs = snoozeMs;
    }
  }
  return validUntilMs;
}

const matchesBoundedStamp = (stamp: BoundedStamp, expected: BoundedStamp, isRunFork: boolean) =>
  stamp.active &&
  stamp.agentSequence === expected.agentSequence &&
  stamp.itemCount === expected.itemCount &&
  stamp.expiredOutputMark === expected.expiredOutputMark &&
  (!isRunFork || stamp.applicationSequence === expected.applicationSequence);

function isThreadNotFound(error: unknown): boolean {
  return (
    Predicate.hasProperty(error, "cause") &&
    Predicate.hasProperty(error.cause, "_tag") &&
    error.cause._tag === "ProjectionStoreThreadNotFoundError"
  );
}

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "orchestration",
  Effect.fnUntraced(function* (handlers) {
    const sql = yield* SqlClient.SqlClient;
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    const projectEnrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
    const digest = yield* Digest.Digest;

    const shellCache = new Map<string, CachedShellSnapshot>();
    const boundedEtagCache = new Map<string, CachedBoundedEtag>();
    let latestCachedShellSequence = -1;

    const evictOlderShellSequences = (sequence: number) => {
      if (sequence <= latestCachedShellSequence) return;
      for (const [key, entry] of shellCache) {
        if (entry.snapshotSequence < sequence) shellCache.delete(key);
      }
      latestCachedShellSequence = sequence;
    };

    // O(1) read-only check catches events, deletes, StepRetention mutations, and fork ancestor edits.
    const readBoundedStamp = Effect.fnUntraced(function* (
      threadId: ThreadId,
      includeApplicationSequence: boolean,
    ) {
      const expiredKey = `expired-output:${threadId}`;
      const [agentSequence, rows, applicationSequence] = yield* Effect.all(
        [
          applicationEvents.latestAgentSequence(threadId),
          sql<{
            readonly active: number | null;
            readonly item_count: number;
            readonly expired_mark: number;
          }>`
            SELECT
              (SELECT deleted_at IS NULL FROM orchestration_v2_projection_threads
               WHERE thread_id = ${threadId}) AS active,
              COALESCE((SELECT item_count FROM orchestration_v2_projection_thread_item_counts
               WHERE thread_id = ${threadId}), 0) AS item_count,
              COALESCE((SELECT last_sequence FROM orchestration_v2_projection_metadata
               WHERE projection_name = ${expiredKey}), -1) AS expired_mark
          `.pipe(NodeSqliteClient.readOnly),
          includeApplicationSequence
            ? applicationEvents.latestApplicationSequence
            : Effect.succeed(0),
        ] as const,
        { concurrency: "unbounded" },
      );
      return {
        active: rows[0]?.active === 1,
        agentSequence,
        itemCount: rows[0]?.item_count ?? 0,
        expiredOutputMark: rows[0]?.expired_mark ?? -1,
        applicationSequence,
      } satisfies BoundedStamp;
    });

    const enrichProjects = <P extends Pick<OrchestrationProjectShell, "id" | "workspaceRoot">>(
      projects: ReadonlyArray<P>,
    ) =>
      Effect.forEach(
        projects,
        (project) =>
          // Use available enrichment only; git probes can take a minute and exceed shell-snapshot budgets.
          projectEnrichment.getAvailable(project.workspaceRoot).pipe(
            Effect.map((enrichment) => ({
              ...project,
              repositoryIdentity: enrichment.repositoryIdentity,
            })),
          ),
        { concurrency: 16 },
      );

    const readValidShellCache = Effect.fnUntraced(function* (key: string, nowMs: number) {
      const entry = shellCache.get(key);
      if (entry === undefined) return undefined;
      if (
        nowMs < entry.cachedAtMs ||
        nowMs >= entry.validUntilMs ||
        nowMs - entry.cachedAtMs >= SHELL_CACHE_MAX_AGE_MS
      ) {
        shellCache.delete(key);
        return undefined;
      }
      if (
        projectIdentitiesDigest(yield* enrichProjects(entry.projects)) !== entry.projectIdentities
      ) {
        shellCache.delete(key);
        return undefined;
      }
      putLru(shellCache, key, entry, SHELL_CACHE_MAX_ENTRIES);
      return entry;
    });

    const buildShellSnapshotEntry = Effect.fn("http.orchestration.loadShellSnapshot")(function* (
      options: ShellSnapshotOptions,
      optionsKey: string,
    ) {
      const builtAtMs = DateTime.toEpochMillis(yield* DateTime.now);
      const { snapshot } = yield* loadSubscriberShellSnapshot({
        sql,
        listShellIndex: threadManagement.listActiveShellIndex(),
        readThreads: (threadIds) =>
          threadManagement.readShellSnapshot({
            location: "active",
            ...(threadIds === undefined ? {} : { threadIds }),
          }),
        listProjects: projectStore.listShells(),
        latestSequence: applicationEvents.latestApplicationSequence,
        options,
      });
      const projects = yield* enrichProjects(snapshot.projects);
      const projectIdentities = projectIdentitiesDigest(projects);
      const json = yield* encodeShellHttpSnapshotJson({
        ...snapshot,
        eventLogId: applicationEvents.eventLogId,
        projects,
        projectIdentities,
        ...(options.compactShell ? { compactShell: true as const } : {}),
        ...(options.compactIds ? { idTable: true as const } : {}),
      }).pipe(
        Effect.catch((cause) =>
          Effect.die(new HttpApiError.HttpApiSchemaError({ kind: "Body", cause })),
        ),
      );
      const encodedBytes = new TextEncoder().encode(json);
      const hash = yield* digest.digestHex(Digest.sha256, encodedBytes);
      return {
        key: `${applicationEvents.eventLogId}:${snapshot.snapshotSequence}:${optionsKey}`,
        snapshotSequence: snapshot.snapshotSequence,
        projectIdentities,
        projects: projects.map(({ id, workspaceRoot }) => ({ id, workspaceRoot })),
        cachedAtMs: builtAtMs,
        validUntilMs: shellSnapshotValidUntilMs(snapshot, options.omitOlderSettled, builtAtMs),
        json,
        jsonBytes: encodedBytes.byteLength,
        etag: `W/"shs-${hash.slice(0, 32)}"`,
      } satisfies CachedShellSnapshot;
    });

    type ShellBuildError = Effect.Error<ReturnType<typeof buildShellSnapshotEntry>>;
    const inFlightShellBuilds = new Map<
      string,
      Deferred.Deferred<InFlightShellResult<ShellBuildError>>
    >();

    const loadShellSnapshot = Effect.fnUntraced(function* (options: ShellSnapshotOptions) {
      const optionsKey = flagsKey([
        options.omitIdleSubagents,
        options.omitOlderSettled,
        options.compactShell,
        options.compactIds,
      ]);
      for (;;) {
        const latestSequence = yield* applicationEvents.latestApplicationSequence;
        evictOlderShellSequences(latestSequence);
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const key = `${applicationEvents.eventLogId}:${latestSequence}:${optionsKey}`;
        const cached = yield* readValidShellCache(key, nowMs);
        if (cached !== undefined) return cached;

        const existing = inFlightShellBuilds.get(key);
        if (existing !== undefined) {
          const outcome = yield* Deferred.await(existing);
          if (outcome._tag === "retry") continue;
          if (outcome._tag === "err") return yield* Effect.failCause(outcome.cause);
          if (nowMs < outcome.entry.validUntilMs) return outcome.entry;
          continue;
        }

        const deferred = yield* Deferred.make<InFlightShellResult<ShellBuildError>>();
        inFlightShellBuilds.set(key, deferred);
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(restore(buildShellSnapshotEntry(options, optionsKey)));
            if (inFlightShellBuilds.get(key) === deferred) inFlightShellBuilds.delete(key);
            if (Exit.isSuccess(exit)) {
              const entry = exit.value;
              if (
                entry.jsonBytes <= SHELL_CACHE_ENTRY_MAX_BYTES &&
                entry.validUntilMs > entry.cachedAtMs
              ) {
                evictOlderShellSequences(entry.snapshotSequence);
                if (entry.snapshotSequence >= latestCachedShellSequence) {
                  putLru(shellCache, entry.key, entry, SHELL_CACHE_MAX_ENTRIES);
                }
              }
              yield* Deferred.succeed(deferred, { _tag: "ok", entry });
              return entry;
            }
            yield* Deferred.succeed(
              deferred,
              Cause.hasInterruptsOnly(exit.cause)
                ? { _tag: "retry" }
                : { _tag: "err", cause: exit.cause },
            );
            return yield* Effect.failCause(exit.cause);
          }),
        );
      }
    });

    // A client that holds rows names their cursor; a small answer tells it to keep them.
    const answerShellSnapshot = Effect.fn("http.orchestration.answerShellSnapshot")(function* (
      query: {
        readonly omitIdleSubagents?: string;
        readonly omitOlderSettled?: string;
        readonly resumeFrom?: string;
        readonly eventLogId?: string;
        readonly compactShell?: string;
        readonly compactIds?: string;
      },
      ifNoneMatch: string | undefined,
    ) {
      const resumeFrom = query.resumeFrom === undefined ? Number.NaN : Number(query.resumeFrom);
      const answer = yield* loadShellUnlessResumable({
        events: applicationEvents,
        resumeFrom: Number.isSafeInteger(resumeFrom) && resumeFrom >= 0 ? resumeFrom : undefined,
        eventLogId: query.eventLogId,
        loadSnapshot: loadShellSnapshot({
          omitIdleSubagents: query.omitIdleSubagents === "1",
          omitOlderSettled: query.omitOlderSettled === "1",
          compactShell: query.compactShell === "1",
          compactIds: query.compactIds === "1",
        }),
      });
      if ("resumable" in answer) {
        return HttpServerResponse.text('{"resumable":true}', { contentType: "application/json" });
      }
      if (matchesIfNoneMatch(ifNoneMatch, answer.etag)) {
        return notModifiedResponse(answer.etag);
      }
      return HttpServerResponse.text(answer.json, {
        contentType: "application/json",
        headers: {
          etag: answer.etag,
          "cache-control": "private, no-cache",
          vary: "Accept-Encoding",
        },
      });
    });

    const loadThreadSnapshot = Effect.fn("http.orchestration.loadThreadSnapshot")(function* (
      threadId: Parameters<typeof threadManagement.getThreadSnapshot>[0],
      failureReason:
        | "orchestration_thread_snapshot_failed"
        | "orchestration_thread_bounded_snapshot_failed"
        | "orchestration_thread_history_failed",
    ) {
      return yield* threadManagement.getThreadSnapshot(threadId).pipe(
        Effect.map((snapshot) => ({
          ...snapshot,
          projection: projectThreadProjectionForWire(snapshot.projection),
        })),
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            if (isThreadNotFound(error)) {
              return yield* failEnvironmentNotFound("thread_not_found");
            }
            return yield* failEnvironmentInternal(failureReason, error);
          }),
        ),
      );
    });

    const loadThreadSnapshotWindow = Effect.fn("http.orchestration.loadThreadSnapshotWindow")(
      function* (
        threadId: Parameters<typeof threadManagement.getThreadSnapshot>[0],
        anchorItemId?: Parameters<
          typeof threadManagement.getThreadSnapshotWindow
        >[1]["anchorItemId"],
        anchorThreadId?: Parameters<
          typeof threadManagement.getThreadSnapshotWindow
        >[1]["anchorThreadId"],
        deferWork: boolean | DeferredWorkMode = false,
        pruneOffWindowMessages = false,
        detachPrompt = false,
      ) {
        return yield* threadManagement
          .getThreadSnapshotWindow(threadId, {
            rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
            deferWork,
            pruneOffWindowMessages,
            detachPrompt,
            userTurnLimit:
              anchorItemId === undefined
                ? THREAD_HISTORY_PAGE_POLICY.maxUserTurns
                : OLDER_THREAD_USER_TURN_LIMIT,
            ...(anchorItemId === undefined ? {} : { anchorItemId }),
            ...(anchorThreadId === undefined ? {} : { anchorThreadId }),
          })
          .pipe(
            Effect.map((snapshot) => ({
              ...snapshot,
              projection: projectThreadProjectionForWire(snapshot.projection),
            })),
            Effect.catch(
              Effect.fnUntraced(function* (error) {
                if (isThreadNotFound(error)) {
                  return yield* failEnvironmentNotFound("thread_not_found");
                }
                return yield* failEnvironmentInternal("orchestration_thread_history_failed", error);
              }),
            ),
          );
      },
    );

    return handlers
      .handle(
        "shellSnapshot",
        Effect.fn("environment.orchestration.shellSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* answerShellSnapshot(args.query, args.request.headers["if-none-match"]).pipe(
            traceLocalHandlerWork,
            Effect.catch((cause) =>
              failEnvironmentInternal("orchestration_snapshot_failed", cause),
            ),
          );
        }),
      )
      .handle(
        "threadSnapshot",
        Effect.fn("environment.orchestration.threadSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const body = yield* loadThreadSnapshot(
            args.params.threadId,
            "orchestration_thread_snapshot_failed",
          ).pipe(
            Effect.flatMap((snapshot) =>
              encodeThreadSnapshotBody({
                snapshotSequence: snapshot.snapshotSequence,
                projection: snapshot.projection,
              }).pipe(
                // The same defect, and the same empty 500, as a failed response encoding.
                Effect.catch((cause) =>
                  Effect.die(new HttpApiError.HttpApiSchemaError({ kind: "Body", cause })),
                ),
              ),
            ),
            traceLocalHandlerWork,
          );
          return HttpServerResponse.stream(body, { contentType: "application/json" });
        }),
      )
      .handle(
        "threadTranscript",
        Effect.fn("environment.orchestration.threadTranscript")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* threadManagement.getThreadTranscript(args.params.threadId).pipe(
            Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, environment),
            traceLocalHandlerWork,
            Effect.catch(
              Effect.fnUntraced(function* (error) {
                if (isThreadTranscriptTooLargeError(error)) {
                  return yield* failEnvironmentInvalidRequest("thread_transcript_too_large");
                }
                if (isThreadNotFound(error)) {
                  return yield* failEnvironmentNotFound("thread_not_found");
                }
                return yield* failEnvironmentInternal(
                  "orchestration_thread_snapshot_failed",
                  error,
                );
              }),
            ),
          );
        }),
      )
      .handle(
        "threadBoundedSnapshot",
        Effect.fn("environment.orchestration.threadBoundedSnapshot")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const deferWork = args.query.deferWork === "1";
          const deferTurns = deferWork && args.query.deferTurns === "1";
          const compactTurnItems = args.query.compactTurnItems === "1";
          const dedupeBodies = args.query.dedupeBodies === "1";
          const compactIds = args.query.compactIds === "1";
          const compactItemBodies = args.query.compactItemBodies === "1";
          const pruneOffWindowMessages = args.query.pruneOffWindowMessages === "1";
          const historyGap = args.query.historyGap === "1";
          const cacheKey = `${applicationEvents.eventLogId}:${args.params.threadId}:${flagsKey([
            deferWork,
            deferTurns,
            compactTurnItems,
            dedupeBodies,
            compactIds,
            compactItemBodies,
            pruneOffWindowMessages,
            historyGap,
          ])}`;
          const ifNoneMatch = args.request.headers["if-none-match"];
          if (ifNoneMatch !== undefined) {
            const cached = boundedEtagCache.get(cacheKey);
            if (cached !== undefined && matchesIfNoneMatch(ifNoneMatch, cached.etag)) {
              const stamp = yield* readBoundedStamp(args.params.threadId, cached.isRunFork).pipe(
                Effect.orElseSucceed(() => undefined),
              );
              if (stamp !== undefined && matchesBoundedStamp(stamp, cached, cached.isRunFork)) {
                putLru(boundedEtagCache, cacheKey, cached, BOUNDED_ETAG_CACHE_MAX_ENTRIES);
                return notModifiedResponse(cached.etag);
              }
              boundedEtagCache.delete(cacheKey);
            }
          }
          const beforeStamp = yield* readBoundedStamp(args.params.threadId, true).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          const snapshot = yield* loadThreadSnapshotWindow(
            args.params.threadId,
            undefined,
            undefined,
            deferWork ? (deferTurns ? "turn" : true) : false,
            pruneOffWindowMessages,
            historyGap,
          ).pipe(traceLocalHandlerWork);
          const bounded = buildBoundedThreadProjection({
            projection: snapshot.projection,
            snapshotSequence: snapshot.snapshotSequence,
            pruneOffWindowMessages,
            detachedPrompt: snapshot.detachedPrompt,
          });
          const payload = {
            snapshotSequence: snapshot.snapshotSequence,
            ...boundedSnapshotResponseFields({
              bounded,
              compactTurnItems,
              dedupeBodies,
              compactIds,
              compactItemBodies,
            }),
          };
          const json = yield* encodeBoundedThreadSnapshotJson(payload).pipe(
            Effect.catch((cause) =>
              Effect.die(new HttpApiError.HttpApiSchemaError({ kind: "Body", cause })),
            ),
          );
          const hash = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(json));
          const etag = `W/"tbs-${hash.slice(0, 32)}"`;
          const isRunFork = snapshot.projection.thread.forkedFrom?.type === "run";
          const afterStamp = yield* readBoundedStamp(args.params.threadId, isRunFork).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (
            beforeStamp !== undefined &&
            afterStamp !== undefined &&
            afterStamp.agentSequence === snapshot.snapshotSequence &&
            matchesBoundedStamp(afterStamp, beforeStamp, isRunFork)
          ) {
            putLru(
              boundedEtagCache,
              cacheKey,
              { ...afterStamp, etag, isRunFork },
              BOUNDED_ETAG_CACHE_MAX_ENTRIES,
            );
          }
          if (matchesIfNoneMatch(ifNoneMatch, etag)) {
            return notModifiedResponse(etag);
          }
          // Left out of the ETag, so a restarted server still answers 304 for an unchanged thread.
          const body = `{"eventLogId":"${applicationEvents.eventLogId}",${json.slice(1)}`;
          return HttpServerResponse.text(body, {
            contentType: "application/json",
            headers: { etag, "cache-control": "private, no-cache" },
          });
        }),
      )
      .handle(
        "threadHistoryPage",
        Effect.fn("environment.orchestration.threadHistoryPage")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const decoded = Result.try(() => decodeThreadHistoryCursor(args.query.cursor));
          if (Result.isFailure(decoded)) {
            const cause = decoded.failure;
            if (isInvalidThreadHistoryCursorError(cause))
              return yield* failEnvironmentInvalidRequest("invalid_history_cursor");
            return yield* failEnvironmentInternal("orchestration_thread_history_failed", cause);
          }
          const conversationOnly = args.query.view === "conversation";
          const deferTurns =
            !conversationOnly && args.query.deferWork === "1" && args.query.deferTurns === "1";
          return yield* threadManagement
            .getThreadHistoryPage(
              args.params.threadId,
              args.query.cursor,
              args.query.throughEntryId,
              conversationOnly,
              args.query.view === "work"
                ? "work"
                : args.query.detach === "1"
                  ? deferTurns
                    ? "detached-turns"
                    : "detached"
                  : deferTurns
                    ? "deferred-turns"
                    : args.query.deferWork === "1"
                      ? "deferred"
                      : undefined,
              args.query.throughStart === "1",
            )
            .pipe(
              Effect.map((page) => {
                const compacted =
                  args.query.compactItemBodies === "1" ? compactHistoryPageForWire(page) : page;
                const deduped =
                  args.query.dedupeBodies === "1" ? dedupeHistoryPageBodies(compacted) : compacted;
                return args.query.compactIds === "1"
                  ? { ...deduped, idTable: true as const }
                  : deduped;
              }),
              traceLocalHandlerWork,
              Effect.catch(
                Effect.fnUntraced(function* (cause) {
                  if (isThreadNotFound(cause))
                    return yield* failEnvironmentNotFound("thread_not_found");
                  return yield* failEnvironmentInternal(
                    "orchestration_thread_history_failed",
                    cause,
                  );
                }),
              ),
            );
        }),
      );
  }),
);
