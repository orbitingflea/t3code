import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as EffectAcpSchema from "effect-acp/compat";

/** Agents answer replaced prompts at once; one that never does must not hold the turn open. */
const ANSWER_WAIT = "1 second";
const wallClock = Clock.Clock.defaultValue();

const isUnread = (input: {
  readonly stopReason: EffectAcpSchema.PromptResponse["stopReason"];
  readonly superseded: boolean;
  /** Output arrived while this was the latest steer. */
  readonly hasOutput: boolean;
}): boolean => {
  switch (input.stopReason) {
    case "cancelled":
      return input.superseded || !input.hasOutput;
    case "refusal":
    case "error":
      return input.superseded;
    case "max_tokens":
    case "max_turn_requests":
      return input.superseded && !input.hasOutput;
    default:
      return false;
  }
};

/** What the agent's own answer to a steer prompt says about whether it read the steer. */
export function makeAcpSteerReceipt() {
  const settled = Deferred.makeUnsafe<void>();
  let sent = false;
  let hasOutput = false;
  let unread = false;
  return {
    sent(): void {
      sent = true;
      unread = false;
    },
    outputArrived(): void {
      hasOutput = true;
    },
    failed(): boolean {
      hasOutput = false;
      return (unread = true);
    },
    /** Returns whether the steer must be sent again. */
    answeredUnread: (input: Omit<Parameters<typeof isUnread>[0], "hasOutput">) =>
      (unread = isUnread({ ...input, hasOutput })),
    /** The prompt ended, and the steer is pending again if the agent did not read it. */
    settle: Deferred.succeed(settled, undefined),
    get awaitsAnswer() {
      return sent && !Deferred.isDoneUnsafe(settled);
    },
    get unread() {
      return unread;
    },
    settled: Deferred.await(settled),
  };
}

export type AcpSteerReceipt = ReturnType<typeof makeAcpSteerReceipt>;

/**
 * A later steer can end the turn before the agent answers the ones it replaced. Never wait while
 * holding the runtime callback permit: the agent's messages arrive in order, and a session update
 * ahead of the answer needs that permit.
 */
export const awaitSteerAnswers = (receipts: ReadonlyArray<AcpSteerReceipt>) =>
  Effect.suspend(() => {
    const awaited = receipts.filter((receipt) => receipt.awaitsAnswer);
    if (awaited.length === 0) return Effect.void;
    return Effect.forEach(awaited, (receipt) => receipt.settled, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(
      Effect.timeoutOption(ANSWER_WAIT),
      Effect.provideService(Clock.Clock, wallClock),
      Effect.asVoid,
    );
  });
