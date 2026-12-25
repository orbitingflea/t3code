import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  isDelegatedAppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { latestRootProviderFailure, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { isScheduledFreshRun } from "../../orchestration-v2/contextBoundary.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { continuationFailedBeforePrompt } from "../../orchestration-v2/RestartBackgroundNote.ts";
import type * as ServerSettings from "../../serverSettings.ts";
import { loadBoundedRecoveryProjection } from "../recoveryProjection.ts";

export const ACCOUNT_SWITCH_RETRY_PREFIX = "account-switch-retry:";
export const MAX_ACCOUNT_SWITCH_RETRIES = 3;
export const MAX_ACCOUNT_SWITCH_AGE_MS = 24 * 60 * 60 * 1_000;
export const ACCOUNT_SWITCH_POLL_INTERVAL_MS = 5_000;

const SKIP = { kind: "skip" } as const;
const ENDED = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
const toMs = DateTime.toEpochMillis;

export const loadRecoveryProjection = (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  threadId: ThreadId,
  sql?: SqlClient.SqlClient,
) =>
  loadBoundedRecoveryProjection(store, threadId, {
    retryPrefix: ACCOUNT_SWITCH_RETRY_PREFIX,
    maxConsecutiveRetries: MAX_ACCOUNT_SWITCH_RETRIES,
    includeAntigravityContext: true,
    ...(sql === undefined ? {} : { sql }),
  });

type Projection = Effect.Success<ReturnType<typeof loadRecoveryProjection>>;

export function antigravityAccountSwitchRecoveryDecision(p: Projection, nowMs: number) {
  const { thread: t, runs, turnItems: items, messages, attempts, providerThreads: pts } = p;
  if (
    t.deletedAt !== null ||
    t.archivedAt !== null ||
    t.settledOverride === "settled" ||
    (t.handoff !== undefined && t.handoff.state !== "failed") ||
    isDelegatedAppThread(t) ||
    t.workflowRun != null ||
    runs.some((r) => !ENDED.has(r.status) && !(r.status === "queued" && r.queueHeld === true)) ||
    p.runtimeRequests.some((r) => r.status === "pending")
  )
    return SKIP;
  const executed = runs
    .filter((r) => r.status !== "queued" && !(r.status === "cancelled" && r.startedAt === null))
    .toSorted((a, b) => (runRanAfter(b, a) ? 1 : runRanAfter(a, b) ? -1 : 0));
  const latest = executed[0];
  if (
    latest === undefined ||
    latest.status !== "failed" ||
    continuationFailedBeforePrompt(latest, p.providerTurns) ||
    latest.providerInstanceId !== t.providerInstanceId ||
    latest.providerInstanceId !== t.modelSelection.instanceId ||
    items.some(
      (i) =>
        i.runId === latest.id && i.type === "run_interrupt_request" && i.status !== "cancelled",
    ) ||
    messages.some((m) => m.id === latest.userMessageId && idleCompactionOf(m) !== undefined) ||
    isScheduledFreshRun(latest, items) ||
    latestRootProviderFailure(latest, items)?.class !== "usage_limit"
  )
    return SKIP;
  const failedAtMs = toMs(latest.completedAt ?? latest.requestedAt);
  if (!Number.isFinite(failedAtMs) || nowMs - failedAtMs > MAX_ACCOUNT_SWITCH_AGE_MS) return SKIP;
  const nonRetry = executed.findIndex(
    (r) => !r.userMessageId.startsWith(ACCOUNT_SWITCH_RETRY_PREFIX),
  );
  if ((nonRetry === -1 ? executed.length : nonRetry) >= MAX_ACCOUNT_SWITCH_RETRIES) return SKIP;
  const attempt = attempts
    .filter((a) => a.runId === latest.id)
    .toSorted((a, b) => b.attemptOrdinal - a.attemptOrdinal)[0];
  const pt =
    pts.find((x) => x.id === (attempt?.providerThreadId ?? latest.providerThreadId)) ??
    pts
      .filter((x) => x.providerInstanceId === latest.providerInstanceId && x.ownerNodeId === null)
      .toSorted((a, b) => toMs(b.updatedAt) - toMs(a.updatedAt) || b.id.localeCompare(a.id))[0];
  if (pt?.driver !== "antigravity") return SKIP;
  const snoozedMs = t.snoozedUntil ? toMs(t.snoozedUntil) : 0;
  if (Number.isFinite(snoozedMs) && snoozedMs > nowMs)
    return { kind: "wait" as const, dueAtMs: snoozedMs };
  return {
    kind: "eligible" as const,
    runId: latest.id,
    messageId: MessageId.make(`${ACCOUNT_SWITCH_RETRY_PREFIX}${t.id}:${latest.id}`),
    providerSessionId: pt.providerSessionId,
    nativeThreadId: attempt?.nativeThreadId ?? pt.nativeThreadRef?.nativeId ?? null,
    ...(latest.outputSchema === undefined ? {} : { outputSchema: latest.outputSchema }),
  };
}

type Eligible = Extract<
  ReturnType<typeof antigravityAccountSwitchRecoveryDecision>,
  { readonly kind: "eligible" }
>;

export const buildAccountSwitchRetryCommand = (i: {
  readonly threadId: ThreadId;
  readonly decision: Eligible;
  readonly commandId: CommandId;
}): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> => ({
  type: "message.dispatch",
  commandId: i.commandId,
  messageId: i.decision.messageId,
  threadId: i.threadId,
  text: "Continue where you left off.",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "agent",
  creationSource: "server",
  ...(i.decision.outputSchema === undefined ? {} : { outputSchema: i.decision.outputSchema }),
});

export const isStaleAccountSwitchRetryUnderLock = (
  command: OrchestrationV2ServerCommand,
  deps: {
    readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  },
) =>
  command.type === "message.dispatch" &&
  command.creationSource === "server" &&
  command.messageId.startsWith(ACCOUNT_SWITCH_RETRY_PREFIX)
    ? Effect.gen(function* () {
        if ((yield* deps.projectionStore.findThread(command.threadId)) === null) return true;
        const proj = yield* loadRecoveryProjection(deps.projectionStore, command.threadId);
        const s = yield* deps.serverSettings.getSettings.pipe(Effect.orDie);
        const { projectId, modelSelection: ms } = proj.thread;
        if (!resolveProjectProviderInstanceEnabled(s, projectId, ms.instanceId)) return true;
        const d = antigravityAccountSwitchRecoveryDecision(proj, toMs(yield* DateTime.now));
        return d.kind !== "eligible" || d.messageId !== command.messageId;
      }).pipe(Effect.withSpan("fork.antigravityAccountSwitchRecovery.isStaleUnderLock"))
    : Effect.succeed(false);
