import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import {
  type AcpForegroundIdleHost,
  type AcpForegroundIdleTurnView,
  type OpenPromptSlot,
  sessionAwaitsBackgroundWork,
} from "./types.ts";
import type { ForegroundIdleWireMachine } from "./wireMachine.ts";

const DEFAULT_OPEN_SLOT_WATCHDOG_TIMEOUT_MS = 15 * 60_000;
const WATCHDOG_SLICE_MS = 30_000;
const WATCHDOG_HOST_SLEEP_TOLERANCE_MS = 30_000;

const makeWatchdogTimeoutFailure = (
  runtimeHarness: string,
  timeoutMs: number,
): OrchestrationV2ProviderFailure => {
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
  return makeProviderFailure({
    class: "provider_error",
    message: `${runtimeHarness} sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so T3 Code stopped the turn and restarted the agent. Send a message to continue.`,
    retryable: true,
  });
};

/** Forks a host-sleep-tolerant watchdog that retires idle or hung released prompt slots. */
export function makeOpenSlotWatchdog<Turn extends AcpForegroundIdleTurnView>(
  host: AcpForegroundIdleHost<Turn>,
  wire: ForegroundIdleWireMachine<Turn>,
): (slot: OpenPromptSlot) => Effect.Effect<Fiber.Fiber<void, never>> {
  const isWatchdogPaused = Effect.fnUntraced(function* (slot: OpenPromptSlot) {
    if (yield* host.hasOpenRequests()) return true;
    if (yield* sessionAwaitsBackgroundWork(host, slot.sessionId)) return true;
    const active = yield* Ref.get(host.activeTurn);
    if (active !== null && !active.finalized && active.nativeThreadId === slot.sessionId) {
      if (host.hasActiveTurnDeferredOrOpenWork(active)) return true;
    }
    return false;
  });

  const runOpenSlotWatchdog = Effect.fn("AcpForegroundIdle.watchdog")(function* (
    slot: OpenPromptSlot,
  ) {
    const timeoutMs = host.watchdogTimeoutMs ?? DEFAULT_OPEN_SLOT_WATCHDOG_TIMEOUT_MS;
    while (wire.isOpenSlotActive(slot)) {
      const sliceStartedAt = yield* Clock.currentTimeMillis;
      const remaining = slot.lastActivityAt + timeoutMs - sliceStartedAt;
      if (remaining > 0) {
        const slice = Math.min(remaining, WATCHDOG_SLICE_MS);
        yield* Effect.sleep(Duration.millis(slice));
        const now = yield* Clock.currentTimeMillis;
        if (
          wire.isOpenSlotActive(slot) &&
          now - sliceStartedAt > slice + WATCHDOG_HOST_SLEEP_TOLERANCE_MS
        ) {
          slot.lastActivityAt = now;
        }
        continue;
      }

      const outcome = yield* host.runtimeTransitionPermit.withPermit(
        Effect.gen(function* () {
          const phase1 = yield* host.runCallbackAtGeneration(
            slot.generation,
            Effect.gen(function* () {
              if (!wire.isOpenSlotActive(slot)) return { _tag: "done" as const };
              const now = yield* Clock.currentTimeMillis;
              if (slot.lastActivityAt + timeoutMs > now) return { _tag: "rearm" as const };
              if (yield* isWatchdogPaused(slot)) {
                slot.lastActivityAt = now;
                return { _tag: "rearm" as const };
              }
              return { _tag: "probe" as const, seq0: slot.wireSeq };
            }),
          );
          if (Option.isNone(phase1) || phase1.value._tag === "done") return "done" as const;
          if (phase1.value._tag === "rearm") return "rearm" as const;
          const seq0 = phase1.value.seq0;

          const targetRuntime = host.getRuntime();
          const recordedOutcome = yield* host.flavor!.readOutcome({
            sessionId: slot.sessionId,
            idleIdx: slot.idleIdx,
            stopReason: "end_turn",
            retired: true,
            runtime: targetRuntime,
          });
          const summary = yield* host.flavor!.readConversationSummary(
            slot.sessionId,
            targetRuntime,
          );

          const phase3 = yield* host.runCallbackAtGeneration(
            slot.generation,
            Effect.gen(function* () {
              if (!wire.isOpenSlotActive(slot)) return { _tag: "done" as const };
              const now = yield* Clock.currentTimeMillis;
              if (slot.wireSeq !== seq0 || (yield* isWatchdogPaused(slot))) {
                slot.lastActivityAt = now;
                return { _tag: "rearm" as const };
              }
              const cleanAndFullyIdle =
                recordedOutcome.kind === "clean" &&
                summary !== undefined &&
                summary.status === "CASCADE_RUN_STATUS_IDLE" &&
                summary.notFullyIdle === 0;
              const entered = yield* wire.enterStoppingFromWatchdog({
                slot,
                cleanAndFullyIdle,
                ...(cleanAndFullyIdle
                  ? {}
                  : {
                      failure:
                        recordedOutcome.kind === "failed"
                          ? recordedOutcome.failure
                          : makeWatchdogTimeoutFailure(host.runtimeHarness, timeoutMs),
                      threadDisposition:
                        recordedOutcome.kind === "failed"
                          ? recordedOutcome.threadDisposition
                          : "reusable",
                    }),
              });
              return { _tag: "teardown" as const, ...entered };
            }),
          );
          if (Option.isNone(phase3) || phase3.value._tag === "done") return "done" as const;
          if (phase3.value._tag === "rearm") return "rearm" as const;

          yield* wire
            .driveContainment(phase3.value.stopping, phase3.value.closeDone)
            .pipe(Effect.ignore);
          return "done" as const;
        }),
      );
      if (outcome !== "rearm") return;
    }
  });

  return (slot) => runOpenSlotWatchdog(slot).pipe(Effect.forkIn(host.sessionScope));
}
