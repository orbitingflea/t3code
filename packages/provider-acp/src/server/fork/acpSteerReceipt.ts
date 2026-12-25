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
  let answered: Deferred.Deferred<void> | undefined;
  let hasOutput = false;
  let unread = false;
  const settle = (value: boolean): boolean => {
    unread = value;
    if (answered !== undefined) Deferred.doneUnsafe(answered, Effect.void);
    return value;
  };
  return {
    sent(): void {
      answered = Deferred.makeUnsafe();
      unread = false;
    },
    outputArrived(): void {
      hasOutput = true;
    },
    failed(): boolean {
      hasOutput = false;
      return settle(true);
    },
    /** Returns whether the steer must be sent again. */
    answeredUnread: (input: Omit<Parameters<typeof isUnread>[0], "hasOutput">) =>
      settle(isUnread({ ...input, hasOutput })),
    get unread() {
      return unread;
    },
    answer: Effect.suspend(() => (answered === undefined ? Effect.void : Deferred.await(answered))),
  };
}

export type AcpSteerReceipt = ReturnType<typeof makeAcpSteerReceipt>;

/** A later steer can end the turn before the agent answers the ones it replaced. */
export const awaitReplacedSteerAnswers = (
  steers: ReadonlyArray<{ readonly receipt: AcpSteerReceipt }>,
) =>
  Effect.forEach(steers.slice(0, -1), (steer) => steer.receipt.answer, {
    concurrency: "unbounded",
    discard: true,
  }).pipe(
    Effect.timeoutOption(ANSWER_WAIT),
    Effect.provideService(Clock.Clock, wallClock),
    Effect.asVoid,
  );
