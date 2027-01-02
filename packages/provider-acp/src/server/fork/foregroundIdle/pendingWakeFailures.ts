import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadNativeMetadata,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import {
  type AcpForegroundIdleController,
  type AcpForegroundIdleEarlyFailure,
  type AcpForegroundIdleHost,
  type AcpForegroundIdleTurnView,
  type AcpPendingWakeFailure,
  type OpenPromptSlot,
  updateContinuationState,
} from "./types.ts";

const ANTIGRAVITY_OPEN_PROMPT_MARKER_PREFIX = "antigravity-open-prompt:";

/** Removes persisted foreground-idle pending wake failure metadata from a provider thread. */
export function stripPendingWakeFailureMetadata(
  metadata: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
): OrchestrationV2ProviderThreadNativeMetadata | null {
  if (metadata == null) return null;
  if (!("pendingWakeFailure" in metadata)) return metadata;
  const { pendingWakeFailure: _dropped, ...rest } = metadata;
  return Object.values(rest).some((value) => value !== undefined) ? rest : null;
}

/** Tracks undelivered wake failures, overlays thread markers, and emits synthetic early failures. */
export function createPendingWakeFailureStore<Turn extends AcpForegroundIdleTurnView>(
  host: AcpForegroundIdleHost<Turn>,
) {
  const bySessionId = new Map<string, AcpPendingWakeFailure>();

  const read = (
    sessionId: string,
    persistedMetadata?: OrchestrationV2ProviderThreadNativeMetadata | null,
  ): AcpPendingWakeFailure | null => {
    const inMemory = bySessionId.get(sessionId);
    if (inMemory !== undefined) return inMemory;
    const persisted = persistedMetadata?.pendingWakeFailure ?? null;
    return persisted === null
      ? null
      : { failure: persisted.failure, threadDisposition: persisted.threadDisposition };
  };

  const clear = (sessionId: string): void => {
    bySessionId.delete(sessionId);
    host.clearPersistedPendingWakeFailureInCache(sessionId);
  };

  const finalizeSyntheticEarlyFailure: AcpForegroundIdleController<Turn>["finalizeSyntheticEarlyFailure"] =
    Effect.fnUntraced(function* ({
      sessionId,
      turnInput,
      earlyFailure,
      providerSessionId,
      deriveProviderTurnId,
      resolveInitialMetadata,
      resolveContextUsage,
      publishStartedTurn,
    }) {
      const startedAt = yield* DateTime.now;
      const nativeTurnId = `${sessionId}:turn:${turnInput.providerTurnOrdinal}`;
      const providerTurnId = deriveProviderTurnId(nativeTurnId);
      const completed = yield* Deferred.make<void, never>();
      const promptWireSettled = yield* Deferred.make<void, never>();
      const promptDispatched = yield* Deferred.make<void, never>();
      const promptStarted = yield* Deferred.make<void, never>();
      const foregroundIdle = yield* Deferred.make<void>();
      const earlyContext = yield* Effect.sync(() => {
        const initialNativeMetadata = resolveInitialMetadata(
          sessionId,
          stripPendingWakeFailureMetadata(turnInput.providerThread.nativeMetadata),
        );
        const latestContextUsage = resolveContextUsage(
          sessionId,
          turnInput.providerThread.contextUsage,
        );
        const emptySegment = () => ({
          current: null,
          nextSegment: 0,
          closedNamedSegments: new Map(),
        });
        const created = {
          input: turnInput,
          runtime: host.getRuntime(),
          providerTurnId,
          nativeThreadId: sessionId,
          nativeTurnId,
          startedAt,
          completed,
          itemOrdinals: new Map(),
          outgoingPrompt: undefined,
          appContextOffered: undefined,
          appContextCommittedSequence: new Map(),
          appContextSequence: 0,
          user: emptySegment(),
          assistant: emptySegment(),
          reasoning: emptySegment(),
          closingAssistantSegments: [],
          nativeGoalEnded: false,
          contextUsage: latestContextUsage,
          nativeMetadata: initialNativeMetadata,
          tools: new Map(),
          claimedToolResults: new Map(),
          recoveredImageChars: 0,
          drainedToolResultKeys: new Set(),
          closedInputRecoveryKeys: new Set(),
          stoppedToolCallIds: new Set(),
          toolUpdatesSkipped: new Map(),
          toolStartedAt: new Map(),
          liveCommandRows: new Map(),
          heldOutput: new Map(),
          subagents: new Map(),
          subagentsBySessionId: new Map(),
          pendingSubagentNotifications: new Map(),
          unawaitedToolCallIds: new Set(),
          daemonToolCallIds: new Set(),
          plans: new Map(),
          interrupted: false,
          interruptRequested: false,
          finalized: false,
          finalizedStatus: null,
          promptSettled: false,
          promptSettledStatus: null,
          workAccepted: false,
          promptWireSettled,
          promptDispatched,
          foregroundIdle,
          promptSequence: 0,
          openingInstructions: undefined,
          outcomeResumed: false,
          promptSentAt: null,
          promptStarted,
          promptUsage: undefined,
          promptUsageCount: 0,
          backgroundFinalizeGeneration: 0,
          unsettledReplyVerifyGeneration: 0,
          unsettledReplyVerifyFiber: undefined,
          replyOpen: false,
          nativePromptId: undefined,
          lastProgressAt: 0,
          lastBackgroundProgressTokens: undefined,
          inactivityWatchdog: undefined,
          inactivityOutcomeCheck: undefined,
          turnOutcomeCheck: undefined,
          steerBoundary: undefined,
          pendingPromptSteers: [],
          transcriptGrewAt: 0,
          steerReceipts: [],
          completedPreSteerStep: null,
          launchNotices: new Map(),
        } as unknown as Turn;
        publishStartedTurn(created, {
          ...turnInput.providerThread,
          providerSessionId,
          status: "active",
          contextUsage: latestContextUsage,
          nativeMetadata: initialNativeMetadata,
          updatedAt: startedAt,
        });
        return created;
      });
      yield* host.finalizeTurn(earlyContext, "failed", earlyFailure.failure, {
        threadDisposition: earlyFailure.threadDisposition,
        ...(earlyFailure.promptDropped ? { promptDropped: true } : {}),
      });
    });

  return {
    record: (
      sessionId: string,
      failure: OrchestrationV2ProviderFailure,
      threadDisposition: "reusable" | "broken",
    ) => {
      bySessionId.set(sessionId, { failure, threadDisposition });
    },
    clear,

    overlayProviderThread: (
      sessionId: string,
      providerThread: OrchestrationV2ProviderThread,
      openSlot: OpenPromptSlot | undefined,
    ): OrchestrationV2ProviderThread => {
      const pendingWakeFailure = bySessionId.get(sessionId);
      let nextTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask> | undefined =
        providerThread.pendingBackgroundTasks;
      const hasExistingMarker =
        nextTasks?.some((task) => task.taskId.startsWith(ANTIGRAVITY_OPEN_PROMPT_MARKER_PREFIX)) ===
        true;
      if (openSlot !== undefined || hasExistingMarker) {
        const filtered = (nextTasks ?? []).filter(
          (task) => !task.taskId.startsWith(ANTIGRAVITY_OPEN_PROMPT_MARKER_PREFIX),
        );
        nextTasks =
          openSlot === undefined
            ? filtered
            : [
                ...filtered,
                {
                  taskId: `${ANTIGRAVITY_OPEN_PROMPT_MARKER_PREFIX}${openSlot.id}`,
                  kind: "background_task",
                  description: "Waiting for background work",
                  awaited: true,
                },
              ];
      }

      const strippedMetadata = stripPendingWakeFailureMetadata(providerThread.nativeMetadata);
      const nextMetadata: OrchestrationV2ProviderThreadNativeMetadata | null =
        pendingWakeFailure === undefined
          ? strippedMetadata
          : strippedMetadata === null
            ? { pendingWakeFailure }
            : { ...strippedMetadata, pendingWakeFailure };

      if (
        nextTasks === providerThread.pendingBackgroundTasks &&
        nextMetadata === (providerThread.nativeMetadata ?? null)
      ) {
        return providerThread;
      }
      return {
        ...providerThread,
        ...(nextTasks === undefined ? {} : { pendingBackgroundTasks: [...nextTasks] }),
        nativeMetadata: nextMetadata,
      };
    },

    consumeForTurnStart: Effect.fnUntraced(function* (
      sessionId: string,
      persistedMetadata: OrchestrationV2ProviderThreadNativeMetadata | null | undefined,
      isContinuationTurn: boolean,
    ): Effect.fn.Return<AcpForegroundIdleEarlyFailure | null> {
      const found = read(sessionId, persistedMetadata);
      if (found === null) return null;
      clear(sessionId);
      yield* updateContinuationState(host, {
        bumpGeneration: true,
        clearRequest: true,
        clearWakeBuffer: isContinuationTurn,
      });
      return {
        failure: found.failure,
        threadDisposition: found.threadDisposition,
        promptDropped: !isContinuationTurn,
      };
    }),

    tryShortCircuitResume: Effect.fnUntraced(function* (
      sessionId: string,
      providerThread: OrchestrationV2ProviderThread,
      providerSessionId: ProviderSessionId,
    ): Effect.fn.Return<OrchestrationV2ProviderThread | undefined> {
      const pending = read(sessionId, providerThread.nativeMetadata);
      if (pending === null) return undefined;
      bySessionId.set(sessionId, pending);
      const now = yield* DateTime.now;
      return {
        ...providerThread,
        providerSessionId,
        status: "idle" as const,
        updatedAt: now,
      };
    }),

    finalizeSyntheticEarlyFailure,
  };
}
