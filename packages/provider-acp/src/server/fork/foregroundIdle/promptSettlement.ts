import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "../../AcpSessionRuntime.ts";
import type { TurnProbeCoordinator } from "./turnProbing.ts";
import {
  type AcpForegroundIdleHost,
  type AcpForegroundIdleOutcomeResult,
  type AcpForegroundIdlePreparedUserTurn,
  type AcpForegroundIdlePromptSettlementTracker,
  type AcpForegroundIdleTurnView,
  type OpenPromptSlot,
  isForegroundIdleSupported,
  sessionAwaitsBackgroundWork,
} from "./types.ts";
import type { ForegroundIdleWireMachine, OpenSlotSettlementOutcome } from "./wireMachine.ts";

/** Coordinates pre-prompt fences over open slots and settlement of released prompt RPCs. */
export function createPromptSettlementCoordinator<Turn extends AcpForegroundIdleTurnView>(input: {
  readonly host: AcpForegroundIdleHost<Turn>;
  readonly wire: ForegroundIdleWireMachine<Turn>;
  readonly probing: Pick<
    TurnProbeCoordinator<Turn>,
    "getReleasedSlotForSequence" | "readB1OutcomeIfSuperseded"
  >;
}) {
  const { host, wire, probing } = input;
  const isSupported = () => isForegroundIdleSupported(host);

  const countUserInputsBeforePrompt = (
    sessionId: string,
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) =>
    !isSupported() || host.flavor === undefined
      ? Effect.undefined
      : host.flavor.countUserInputs(sessionId, runtime);

  const prepareFenceBeforeUserPrompt = Effect.fnUntraced(function* ({
    sessionId,
    runtime,
  }: {
    readonly sessionId: string;
    readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  }) {
    const slot = wire.getOpenSlot(sessionId);
    if (slot === undefined || host.flavor === undefined) {
      return { kind: "proceed" as const, preSupersededIdx: undefined };
    }
    const outcome = yield* host.flavor.readOutcome({
      sessionId,
      idleIdx: slot.idleIdx,
      stopReason: "end_turn",
      runtime,
    });
    return yield* host.runtimeCallbackPermit.withPermit(
      Effect.gen(function* () {
        if (!wire.isOpenSlotActive(slot)) {
          return { kind: "proceed" as const, preSupersededIdx: undefined };
        }
        if (outcome.kind === "failed") {
          yield* wire.failOpenSlotForFence(slot, sessionId);
          return {
            kind: "failed" as const,
            failure: outcome.failure,
            threadDisposition: outcome.threadDisposition,
          };
        }
        yield* wire.supersedeOpenSlot(slot);
        return { kind: "proceed" as const, preSupersededIdx: slot.idleIdx };
      }),
    );
  });

  const classifyReleasedPromptExit = Effect.fnUntraced(function* (
    slot: OpenPromptSlot,
    exit: Exit.Exit<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
  ): Effect.fn.Return<OpenSlotSettlementOutcome> {
    if (Exit.isFailure(exit)) {
      return {
        kind: "failed",
        failure: host.classifyPromptError(Cause.squash(exit.cause)),
        threadDisposition: "reusable",
      };
    }
    const result = exit.value;
    if (result.stopReason === "cancelled") return { kind: "cancelled" };
    if (result.stopReason === "error") {
      return {
        kind: "failed",
        failure:
          host.classifyStopReasonError(result.stopReason, result.error) ??
          makeProviderFailure({ class: "provider_error" }),
        threadDisposition: "reusable",
      };
    }
    const diskOutcome = yield* host.flavor!.readOutcome({
      sessionId: slot.sessionId,
      idleIdx: slot.idleIdx,
      stopReason: result.stopReason,
      runtime: host.getRuntime(),
    });
    if (diskOutcome.kind === "failed") return diskOutcome;
    const stopFailure = host.classifyStopReasonError(result.stopReason, result.error);
    return stopFailure !== undefined
      ? { kind: "failed", failure: stopFailure, threadDisposition: "reusable" }
      : { kind: "clean" };
  });

  const handleReleasedPromptSettlement = (
    slot: OpenPromptSlot,
    exit: Exit.Exit<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
  ) =>
    host.runtimeTransitionPermit.withPermit(
      Effect.gen(function* () {
        if (!wire.isOpenSlotActive(slot)) return;
        if ((yield* Ref.get(host.runtimeCallbackGeneration)) !== slot.generation) return;
        const outcome = yield* classifyReleasedPromptExit(slot, exit);
        yield* host.runCallbackAtGeneration(slot.generation, wire.settleOpenSlot(slot, outcome));
      }),
    );

  return {
    countUserInputsBeforePrompt,

    prepareUserTurnStart: Effect.fnUntraced(function* ({
      sessionId,
      runtime,
      isContinuationTurn,
    }: {
      readonly sessionId: string;
      readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
      readonly isContinuationTurn: boolean;
    }): Effect.fn.Return<AcpForegroundIdlePreparedUserTurn> {
      if (isContinuationTurn) {
        return {
          earlyFailure: null,
          userInputCountBeforePrompt: undefined,
          preSupersededIdx: undefined,
          inheritedBackgroundHold: false,
        };
      }
      const userInputCountBeforePrompt = yield* countUserInputsBeforePrompt(sessionId, runtime);
      const fence = yield* prepareFenceBeforeUserPrompt({ sessionId, runtime });
      if (fence.kind === "failed") {
        return {
          earlyFailure: {
            failure: fence.failure,
            threadDisposition: fence.threadDisposition,
            promptDropped: true,
          },
          userInputCountBeforePrompt,
          preSupersededIdx: undefined,
          inheritedBackgroundHold: false,
        };
      }
      const inheritedBackgroundHold =
        isSupported() &&
        (fence.preSupersededIdx !== undefined ||
          (yield* sessionAwaitsBackgroundWork(host, sessionId)));
      return {
        earlyFailure: null,
        userInputCountBeforePrompt,
        preSupersededIdx: fence.preSupersededIdx,
        inheritedBackgroundHold,
      };
    }),

    trackPromptSettlement: (
      turn: Turn,
      sequence: number,
    ): AcpForegroundIdlePromptSettlementTracker => {
      let handledReleased = false;
      let b1Outcome: AcpForegroundIdleOutcomeResult = { kind: "clean" };
      return {
        onSuccess: Effect.fnUntraced(function* (result, superseded) {
          const releasedSlot = probing.getReleasedSlotForSequence(turn, sequence);
          if (releasedSlot !== undefined) {
            handledReleased = true;
            yield* handleReleasedPromptSettlement(releasedSlot, Exit.succeed(result));
            return;
          }
          if (
            !turn.interrupted &&
            !turn.finalized &&
            !superseded() &&
            result.stopReason !== "cancelled" &&
            result.stopReason !== "error"
          ) {
            b1Outcome = yield* probing.readB1OutcomeIfSuperseded(turn);
          }
        }),
        onCause: (cause) => {
          const releasedSlot = probing.getReleasedSlotForSequence(turn, sequence);
          return releasedSlot === undefined
            ? Effect.failCause(cause)
            : handleReleasedPromptSettlement(releasedSlot, Exit.failCause(cause));
        },
        wasHandledReleased: () => handledReleased,
        mergeHiddenFailure: (outcome) =>
          outcome !== "completed" && outcome !== undefined
            ? outcome
            : b1Outcome.kind === "failed"
              ? {
                  failure: b1Outcome.failure,
                  threadDisposition: b1Outcome.threadDisposition,
                }
              : undefined,
      };
    },
  };
}
