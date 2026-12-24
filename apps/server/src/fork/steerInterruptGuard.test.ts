import { MessageId, ProviderTurnId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  isSteeredDeliveryTargetInterrupted,
  makeSteerInterruptGuard,
  notificationAcceptanceRunIds,
  type SteerInterruptTarget,
} from "./steerInterruptGuard.ts";

const threadId = ThreadId.make("thread-1");
const providerTurnId = ProviderTurnId.make("turn-1");
const runId = RunId.make("run-1");
const target: SteerInterruptTarget = { threadId, providerTurnId };

class TestSteerError {
  readonly args: {
    readonly threadId: ThreadId;
    readonly operation: "steer";
    readonly providerTurnId: ProviderTurnId;
    readonly turnInterrupted: true;
    readonly cause: string;
  };
  constructor(args: {
    readonly threadId: ThreadId;
    readonly operation: "steer";
    readonly providerTurnId: ProviderTurnId;
    readonly turnInterrupted: true;
    readonly cause: string;
  }) {
    this.args = args;
  }
}

describe("makeSteerInterruptGuard", () => {
  it.effect("failIfInterrupted skips projection lookup when runId is undefined", () =>
    Effect.gen(function* () {
      let calls = 0;
      const guard = makeSteerInterruptGuard(
        {
          hasRunInterruptRequest: () => {
            calls += 1;
            return Effect.succeed(true);
          },
        },
        TestSteerError,
      );

      yield* guard.failIfInterrupted(target, undefined, "beforeDelivery");
      expect(calls).toBe(0);
    }),
  );

  it.effect("failIfInterrupted fails with stage-specific cause when interrupt is requested", () =>
    Effect.gen(function* () {
      const guard = makeSteerInterruptGuard(
        {
          hasRunInterruptRequest: () => Effect.succeed(true),
        },
        TestSteerError,
      );

      const beforeExit = yield* guard
        .failIfInterrupted(target, runId, "beforeDelivery")
        .pipe(Effect.exit);
      expect(Exit.isFailure(beforeExit)).toBe(true);
      expect(beforeExit).toEqual(
        Exit.fail(
          new TestSteerError({
            threadId,
            operation: "steer",
            providerTurnId,
            turnInterrupted: true,
            cause: "The target run is being interrupted before the steering message was delivered.",
          }),
        ),
      );

      const inFlightExit = yield* guard
        .failIfInterrupted(target, runId, "inFlight")
        .pipe(Effect.exit);
      expect(inFlightExit).toEqual(
        Exit.fail(
          new TestSteerError({
            threadId,
            operation: "steer",
            providerTurnId,
            turnInterrupted: true,
            cause: "The target run was interrupted while the steering message was in flight.",
          }),
        ),
      );
    }),
  );

  it.effect("failIfInterrupted succeeds when no interrupt is requested", () =>
    Effect.gen(function* () {
      let seen: readonly [ThreadId, RunId] | undefined;
      const guard = makeSteerInterruptGuard(
        {
          hasRunInterruptRequest: (tid, rid) => {
            seen = [tid, rid];
            return Effect.succeed(false);
          },
        },
        TestSteerError,
      );

      yield* guard.failIfInterrupted(target, runId, "inFlight");
      expect(seen).toEqual([threadId, runId]);
    }),
  );

  it.effect("isInterrupted short-circuits terminal statuses and undefined runId", () =>
    Effect.gen(function* () {
      let calls = 0;
      const guard = makeSteerInterruptGuard(
        {
          hasRunInterruptRequest: () => {
            calls += 1;
            return Effect.succeed(true);
          },
        },
        TestSteerError,
      );

      expect(yield* guard.isInterrupted(threadId, "interrupted", undefined)).toBe(true);
      expect(yield* guard.isInterrupted(threadId, "interrupted", runId)).toBe(true);
      expect(yield* guard.isInterrupted(threadId, "completed", runId)).toBe(false);
      expect(yield* guard.isInterrupted(threadId, "running", undefined)).toBe(false);
      expect(calls).toBe(0);

      expect(yield* guard.isInterrupted(threadId, "running", runId)).toBe(true);
      expect(calls).toBe(1);
    }),
  );
});

describe("interrupted steer acceptance helpers", () => {
  const parentRunId = RunId.make("run-parent");
  const steeredRunId = RunId.make("run-steered");
  const messageId = MessageId.make("msg-delivery");
  const ownerMessageId = MessageId.make("msg-owner");

  it("notificationAcceptanceRunIds includes steered target run only when distinct and non-null", () => {
    expect(notificationAcceptanceRunIds(parentRunId, null)).toEqual([parentRunId]);
    expect(notificationAcceptanceRunIds(parentRunId, parentRunId)).toEqual([parentRunId]);
    expect(notificationAcceptanceRunIds(parentRunId, steeredRunId)).toEqual([
      parentRunId,
      steeredRunId,
    ]);
  });

  it("isSteeredDeliveryTargetInterrupted rejects only steered deliveries whose target run was interrupted", () => {
    const runs = [
      { id: parentRunId, userMessageId: ownerMessageId, status: "completed" as const },
      { id: steeredRunId, userMessageId: ownerMessageId, status: "interrupted" as const },
    ];

    expect(isSteeredDeliveryTargetInterrupted(runs, undefined)).toBe(false);
    expect(isSteeredDeliveryTargetInterrupted(runs, { id: messageId, runId: null })).toBe(false);
    expect(
      isSteeredDeliveryTargetInterrupted(runs, { id: messageId, runId: RunId.make("run-missing") }),
    ).toBe(false);
    expect(
      isSteeredDeliveryTargetInterrupted(runs, { id: ownerMessageId, runId: steeredRunId }),
    ).toBe(false);
    expect(isSteeredDeliveryTargetInterrupted(runs, { id: messageId, runId: parentRunId })).toBe(
      false,
    );
    expect(isSteeredDeliveryTargetInterrupted(runs, { id: messageId, runId: steeredRunId })).toBe(
      true,
    );
  });
});
