import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  mergeToolCallState,
  parseSessionUpdateEvent,
  type AcpToolCallState,
} from "../runtimeModel.ts";

export const ACP_IDLE_PIN_ENDED_CAP = 128;

function isTerminalAcpToolStatus(status: AcpToolCallState["status"]): boolean {
  return status === "completed" || status === "failed";
}

export interface AcpIdlePinNonTerminalInput {
  readonly sessionId: string;
  readonly toolCall: AcpToolCallState;
  readonly existingTurnTool?: AcpToolCallState | undefined;
  readonly nowMs: number;
  readonly normalizeToolCall?: ((toolCall: AcpToolCallState) => AcpToolCallState) | undefined;
  readonly toolKeepsSessionAlive: (toolCall: AcpToolCallState) => boolean;
}

export interface AcpIdlePinTracker {
  /** Forgets everything tracked for another session. */
  syncSession(sessionId: string): void;
  observeNonTerminal(input: AcpIdlePinNonTerminalInput): void;
  observeTerminal(sessionId: string, toolCallId: string): void;
  isTracked(sessionId: string | null, toolCallId: string): boolean;
  isTrackedOrEndedDaemon(sessionId: string | null, toolCallId: string): boolean;
  dismissTracked(): void;
  reset(): void;
  readState(activeSessionId: string | null): ProviderAdapter.ProviderAdapterV2IdlePinState;
}

export function createAcpIdlePinTracker(): AcpIdlePinTracker {
  let currentSessionId: string | null = null;
  const tracked = new Map<string, AcpToolCallState>();
  const ended = new Set<string>();
  const endedDaemons = new Set<string>();
  let lastActivityAtMs: number | null = null;

  const syncSession = (sessionId: string): void => {
    if (currentSessionId === sessionId) return;
    currentSessionId = sessionId;
    tracked.clear();
    ended.clear();
    endedDaemons.clear();
    lastActivityAtMs = null;
  };

  const recordBounded = (target: Set<string>, toolCallId: string): void => {
    if (target.has(toolCallId)) return;
    target.add(toolCallId);
    while (target.size > ACP_IDLE_PIN_ENDED_CAP) {
      const oldest = target.values().next().value;
      if (oldest === undefined) break;
      target.delete(oldest);
    }
  };

  return {
    syncSession,

    observeNonTerminal(input) {
      syncSession(input.sessionId);
      const { toolCallId } = input.toolCall;
      if (ended.has(toolCallId)) return;

      const existing = tracked.get(toolCallId);
      if (existing !== undefined) {
        const incomingRawInput = input.toolCall.data.rawInput;
        if (incomingRawInput === undefined || incomingRawInput === null) {
          lastActivityAtMs = input.nowMs;
          return;
        }
        const merged = mergeToolCallState(existing, input.toolCall);
        const normalized = input.normalizeToolCall?.(merged) ?? merged;
        if (input.toolKeepsSessionAlive(normalized)) {
          tracked.set(toolCallId, normalized);
          lastActivityAtMs = input.nowMs;
        } else {
          tracked.delete(toolCallId);
          if (tracked.size === 0) {
            lastActivityAtMs = null;
          }
        }
        return;
      }

      const merged = mergeToolCallState(input.existingTurnTool, input.toolCall);
      const normalized = input.normalizeToolCall?.(merged) ?? merged;
      if (input.toolKeepsSessionAlive(normalized)) {
        tracked.set(toolCallId, normalized);
        lastActivityAtMs = input.nowMs;
      }
    },

    observeTerminal(sessionId, toolCallId) {
      syncSession(sessionId);
      const wasTracked = tracked.delete(toolCallId);
      recordBounded(ended, toolCallId);
      if (wasTracked) {
        recordBounded(endedDaemons, toolCallId);
      }
      if (tracked.size === 0) {
        lastActivityAtMs = null;
      }
    },

    isTracked(sessionId, toolCallId) {
      return sessionId !== null && currentSessionId === sessionId && tracked.has(toolCallId);
    },

    isTrackedOrEndedDaemon(sessionId, toolCallId) {
      return (
        sessionId !== null &&
        currentSessionId === sessionId &&
        (tracked.has(toolCallId) || endedDaemons.has(toolCallId))
      );
    },

    dismissTracked() {
      for (const toolCallId of tracked.keys()) {
        recordBounded(ended, toolCallId);
        recordBounded(endedDaemons, toolCallId);
      }
      tracked.clear();
      lastActivityAtMs = null;
    },

    reset() {
      currentSessionId = null;
      tracked.clear();
      ended.clear();
      endedDaemons.clear();
      lastActivityAtMs = null;
    },

    readState(activeSessionId) {
      if (activeSessionId === null || currentSessionId !== activeSessionId || tracked.size === 0) {
        return { active: false };
      }
      return lastActivityAtMs === null ? { active: true } : { active: true, lastActivityAtMs };
    },
  };
}

export function isNonTerminalTrackedIdlePinUpdate(input: {
  readonly tracker: AcpIdlePinTracker;
  readonly rootSessionId: string;
  readonly notification: EffectAcpSchema.SessionNotification;
  readonly normalizeToolCall?: ((toolCall: AcpToolCallState) => AcpToolCallState) | undefined;
}): boolean {
  const { update } = input.notification;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return false;
  }
  if (!input.tracker.isTrackedOrEndedDaemon(input.rootSessionId, update.toolCallId.trim())) {
    return false;
  }
  return !parseSessionUpdateEvent(input.notification).events.some((event) => {
    if (event._tag !== "ToolCallUpdated") return false;
    const toolCall = input.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
    return isTerminalAcpToolStatus(toolCall.status);
  });
}

export function observeLiveIdlePinIngressBefore(input: {
  readonly tracker: AcpIdlePinTracker;
  readonly notification: EffectAcpSchema.SessionNotification;
  readonly existingTools?: ReadonlyMap<string, AcpToolCallState> | undefined;
  readonly nowMs: number;
  readonly normalizeToolCall?: ((toolCall: AcpToolCallState) => AcpToolCallState) | undefined;
  readonly toolKeepsSessionAlive: (toolCall: AcpToolCallState) => boolean;
}): ReadonlyArray<string> | undefined {
  const { update } = input.notification;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return undefined;
  }
  let terminalIds: Array<string> | undefined;
  for (const event of parseSessionUpdateEvent(input.notification).events) {
    if (event._tag !== "ToolCallUpdated") continue;
    const normalizedForStatus = input.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
    if (isTerminalAcpToolStatus(normalizedForStatus.status)) {
      terminalIds ??= [];
      terminalIds.push(event.toolCall.toolCallId);
      continue;
    }
    input.tracker.observeNonTerminal({
      sessionId: input.notification.sessionId,
      toolCall: event.toolCall,
      existingTurnTool: input.existingTools?.get(event.toolCall.toolCallId),
      nowMs: input.nowMs,
      normalizeToolCall: input.normalizeToolCall,
      toolKeepsSessionAlive: input.toolKeepsSessionAlive,
    });
  }
  return terminalIds;
}

export function makeAcpIdlePinStateProbe(input: {
  readonly tracker: AcpIdlePinTracker;
  readonly toolKeepsSessionAlive?: ((toolCall: AcpToolCallState) => boolean) | undefined;
  readonly stoppedRunQuarantine: Ref.Ref<boolean>;
  readonly runtimeRestartRequired: Ref.Ref<boolean>;
  readonly activeSessionId: Ref.Ref<string | null>;
}): Pick<ProviderAdapter.ProviderAdapterSessionRuntime, "idlePinState"> {
  if (input.toolKeepsSessionAlive === undefined) {
    return {};
  }
  return {
    idlePinState: Effect.gen(function* () {
      if (
        (yield* Ref.get(input.stoppedRunQuarantine)) ||
        (yield* Ref.get(input.runtimeRestartRequired))
      ) {
        return { active: false };
      }
      return input.tracker.readState(yield* Ref.get(input.activeSessionId));
    }),
  };
}

export const runWithLiveIdlePinIngress = Effect.fnUntraced(function* <
  E,
  R,
  Turn extends {
    readonly nativeThreadId: string;
    readonly tools: ReadonlyMap<string, AcpToolCallState>;
  },
>(input: {
  readonly tracker: AcpIdlePinTracker;
  readonly notification: EffectAcpSchema.SessionNotification;
  readonly toolKeepsSessionAlive?: ((toolCall: AcpToolCallState) => boolean) | undefined;
  readonly normalizeToolCall?: ((toolCall: AcpToolCallState) => AcpToolCallState) | undefined;
  readonly stoppedRunQuarantine: Ref.Ref<boolean>;
  readonly activeSessionId: Ref.Ref<string | null>;
  readonly loadingSessionId: Ref.Ref<string | null>;
  readonly activeTurn: Ref.Ref<Turn | null>;
  readonly run: Effect.Effect<void, E, R>;
}) {
  const { toolKeepsSessionAlive, notification } = input;
  const isEligible = Effect.gen(function* () {
    if (yield* Ref.get(input.stoppedRunQuarantine)) return null;
    const rootSessionId = yield* Ref.get(input.activeSessionId);
    if (
      rootSessionId === null ||
      notification.sessionId !== rootSessionId ||
      (yield* Ref.get(input.loadingSessionId)) === notification.sessionId
    ) {
      return null;
    }
    return rootSessionId;
  });

  let terminalIds: ReadonlyArray<string> | undefined;
  if (toolKeepsSessionAlive !== undefined) {
    const rootSessionId = yield* isEligible;
    if (rootSessionId !== null) {
      const turn = yield* Ref.get(input.activeTurn);
      terminalIds = observeLiveIdlePinIngressBefore({
        tracker: input.tracker,
        notification,
        existingTools: turn?.nativeThreadId === rootSessionId ? turn.tools : undefined,
        nowMs: yield* Clock.currentTimeMillis,
        normalizeToolCall: input.normalizeToolCall,
        toolKeepsSessionAlive,
      });
    }
  }
  yield* input.run;
  if (terminalIds !== undefined && (yield* isEligible) !== null) {
    for (const toolCallId of terminalIds) {
      input.tracker.observeTerminal(notification.sessionId, toolCallId);
    }
  }
});
