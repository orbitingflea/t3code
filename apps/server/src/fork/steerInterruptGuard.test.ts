import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";

import {
  isSteeredDeliveryTargetInterrupted,
  notificationAcceptanceRunIds,
} from "./steerInterruptGuard.ts";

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
