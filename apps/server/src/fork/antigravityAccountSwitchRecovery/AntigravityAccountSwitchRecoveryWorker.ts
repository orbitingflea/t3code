import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { routineSpan } from "@t3tools/shared/observability";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerConfig from "../../config.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as DueHint from "../../scheduling/DueHint.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Cli from "../antigravityCliRuntime/antigravityCliRuntime.ts";
import { isLaunchHookEnabled } from "../launchHook/launchHook.ts";
import * as R from "./AntigravityAccountSwitchRecovery.ts";

const readDiskCli = Effect.fnUntraced(
  function* (stateDir: string, sessionId: string) {
    const found = yield* Cli.readAntigravitySessionState({ stateDir, sessionId });
    if (found._tag !== "found") return "missing" as const;
    if (found.state.appFolder !== "antigravity-cli") return "managed" as const;
    const token = (yield* Path.Path).join(
      found.state.root,
      "antigravity-cli",
      Cli.ANTIGRAVITY_CLI_TOKEN_FILE,
    );
    return yield* Cli.readAntigravityCliAccount(token, {
      digest: yield* Digest.Digest,
      fileSystem: yield* FileSystem.FileSystem,
    });
  },
  Effect.catchCause(() => Effect.succeed("missing" as const)),
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    if (isLaunchHookEnabled(yield* HostProcess.Environment)) return;
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const nextId = (yield* SecureRandom.SecureRandom).uuidV4();
    const observed = new Map<string, Cli.AntigravityCliAccount | null>();
    const due = DueHint.make();
    const onEvent = (e: OrchestrationV2DomainEvent) =>
      e.type.startsWith("thread.") ||
      e.type === "run.updated" ||
      e.type === "runtime-request.updated" ||
      (e.type === "turn-item.updated" && e.payload.type === "error")
        ? due.invalidate
        : Effect.void;
    yield* forkParked(Stream.runForEach(orchestrator.streamDomainEvents, onEvent));
    yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
    const sweep = Effect.fn("AntigravityAccountSwitchRecoveryWorker.sweep", {
      attributes: routineSpan,
    })(function* () {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (yield* due.isIdle(nowMs)) return;
      const readVersion = yield* due.version;
      const prefs = yield* settings.getSettings;
      const rows = yield* sql<{ readonly thread_id: ThreadId }>`
        SELECT t.thread_id FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND t.thread_id IN (
          SELECT f.thread_id FROM orchestration_v2_projection_turn_items f
          WHERE f.type = 'error' AND f.status = 'failed'
            AND CASE WHEN json_valid(f.payload_json)
              THEN json_extract(f.payload_json, '$.failure.class') = 'usage_limit' ELSE 0 END
        )`;
      const eligible = new Set<string>();
      let acted = false;
      let hadError = false;
      let nextDueMs = Infinity;
      const check = Effect.fnUntraced(function* (threadId: ThreadId) {
        const proj = yield* R.loadRecoveryProjection(projections, threadId);
        const { projectId, modelSelection: ms } = proj.thread;
        if (!resolveProjectProviderInstanceEnabled(prefs, projectId, ms.instanceId))
          return Infinity;
        const d = R.antigravityAccountSwitchRecoveryDecision(proj, nowMs);
        if (d.kind === "wait") return d.dueAtMs;
        if (d.kind !== "eligible") return Infinity;
        const key = `${threadId}:${d.runId}`;
        eligible.add(key);
        const live = d.providerSessionId ? yield* sessions.get(d.providerSessionId) : Option.none();
        const probe = Option.isSome(live) ? live.value.accountChanged : undefined;
        let changed = probe !== undefined && (yield* probe);
        if (
          !changed &&
          (probe === undefined || (!observed.has(key) && d.nativeThreadId !== null))
        ) {
          const disk =
            d.nativeThreadId === null ? "missing" : yield* readDiskCli(stateDir, d.nativeThreadId);
          if (disk === "managed" || (probe === undefined && disk === "missing")) return Infinity;
          if (disk !== "missing") {
            if (probe === undefined && observed.has(key))
              changed = Cli.isAntigravityAccountChanged(observed.get(key) ?? null, disk);
            if (!observed.has(key)) observed.set(key, disk);
          }
        }
        if (!changed) return nowMs + R.ACCOUNT_SWITCH_POLL_INTERVAL_MS;
        acted = true;
        const commandId = CommandId.make(`${d.messageId}:${yield* nextId}`);
        yield* threads.dispatch(
          R.buildAccountSwitchRetryCommand({ threadId, decision: d, commandId }),
        );
        return Infinity;
      });
      for (const { thread_id } of rows) {
        const dueMs = yield* check(thread_id).pipe(
          Effect.catchCause((cause) => {
            acted = hadError = true;
            return Effect.logWarning("fork.antigravity-account-switch-recovery.sweep-failed", {
              threadId: thread_id,
              cause,
            }).pipe(Effect.as(Infinity));
          }),
        );
        nextDueMs = Math.min(nextDueMs, dueMs);
      }
      if (!hadError) for (const k of observed.keys()) if (!eligible.has(k)) observed.delete(k);
      if (!acted) yield* due.record(readVersion, nextDueMs, nowMs);
    });
    yield* (yield* Scheduler.Scheduler).register("antigravity-account-switch-recovery", sweep());
  }),
);
