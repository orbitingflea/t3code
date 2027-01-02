import {
  MessageId,
  NonNegativeInt,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
  ThreadCaptain,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { captainStatus, selectCaptainConversation } from "./captain.ts";

const threadId = ThreadId.make("captain-thread");
const run1 = RunId.make("run-1");
const run2 = RunId.make("run-2");
const run3 = RunId.make("run-3");
const promotedAt = "2026-01-01T00:00:00.000Z";
const captain: ThreadCaptain = { promotedAt };
const emptyCounts = { working: 0, needsYou: 0, asks: false };

function baseItem(position: number, runId: RunId, ordinal: number) {
  const at = DateTime.makeUnsafe(`2026-01-01T00:00:0${position}.000Z`);
  return {
    id: TurnItemId.make(`item-${position}`),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: NonNegativeInt.make(ordinal),
    status: "completed" as const,
    title: null,
    startedAt: at,
    updatedAt: at,
    completedAt: at,
  };
}

function row(position: number, item: OrchestrationV2TurnItem): OrchestrationV2ProjectedTurnItem {
  return {
    position: NonNegativeInt.make(position),
    visibility: "local",
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  };
}

function userMessage(
  position: number,
  runId: RunId,
  ordinal: number,
  text: string,
  messageId = MessageId.make(`msg-${position}`),
): OrchestrationV2ProjectedTurnItem {
  return row(position, {
    ...baseItem(position, runId, ordinal),
    type: "user_message",
    createdBy: "user",
    creationSource: "web",
    messageId,
    inputIntent: "turn_start",
    text,
    attachments: [],
  });
}

function replyTool(
  position: number,
  runId: RunId,
  ordinal: number,
  text: string,
): OrchestrationV2ProjectedTurnItem {
  return row(position, {
    ...baseItem(position, runId, ordinal),
    type: "dynamic_tool",
    toolName: "mcp__t3-code__message_user",
    input: { message: text },
    output: { sentMessage: text },
  });
}

function compactionItem(
  position: number,
  runId: RunId,
  ordinal: number,
  automatic?: boolean,
): OrchestrationV2ProjectedTurnItem {
  return row(position, {
    ...baseItem(position, runId, ordinal),
    type: "compaction",
    driver: null,
    ...(automatic === undefined ? {} : { automatic }),
  });
}

describe("captainStatus compaction handling", () => {
  it("clears unanswered status when /compact with instructions completes a compaction", () => {
    const rows = [
      userMessage(1, run1, 1, "ship the release"),
      replyTool(2, run1, 2, "On it."),
      userMessage(3, run2, 1, "/compact keep test status"),
      compactionItem(4, run2, 2),
    ];
    const shown = selectCaptainConversation(rows, captain);
    expect(shown).toHaveLength(3);
    expect(
      captainStatus({ rows, shown, sending: false, working: false, counts: emptyCounts }, mSource),
    ).toBeNull();
  });

  it("keeps unanswered status when /compact with instructions does not compact", () => {
    const rows = [
      userMessage(1, run1, 1, "ship the release"),
      replyTool(2, run1, 2, "On it."),
      userMessage(3, run2, 1, "/compact keep test status"),
    ];
    const shown = selectCaptainConversation(rows, captain);
    expect(
      captainStatus({ rows, shown, sending: false, working: false, counts: emptyCounts }, mSource),
    ).toEqual({ kind: "unanswered" });
  });

  it("keeps unanswered status when /compact with instructions only triggers automatic compaction", () => {
    const rows = [
      userMessage(1, run1, 1, "ship the release"),
      replyTool(2, run1, 2, "On it."),
      userMessage(3, run2, 1, "/compact keep test status"),
      compactionItem(4, run2, 2, true),
    ];
    const shown = selectCaptainConversation(rows, captain);
    expect(
      captainStatus({ rows, shown, sending: false, working: false, counts: emptyCounts }, mSource),
    ).toEqual({ kind: "unanswered" });
  });

  it("clears unanswered status when a restart-repeated /compact with instructions completes", () => {
    const rows = [
      userMessage(1, run1, 1, "ship the release"),
      replyTool(2, run1, 2, "On it."),
      userMessage(3, run2, 1, "/compact keep test status"),
      userMessage(
        4,
        run3,
        1,
        "/compact keep test status",
        MessageId.make(`message:restart-continuation:${run2}`),
      ),
      compactionItem(5, run3, 2),
    ];
    const shown = selectCaptainConversation(rows, captain);
    expect(
      captainStatus({ rows, shown, sending: false, working: false, counts: emptyCounts }, mSource),
    ).toBeNull();
  });

  it("keeps unanswered status for an earlier unanswered message or auto-compacted normal turn", () => {
    const priorUnanswered = [
      userMessage(1, run1, 1, "ship the release"),
      userMessage(2, run2, 1, "/compact keep test status"),
      compactionItem(3, run2, 2),
    ];
    expect(
      captainStatus(
        {
          rows: priorUnanswered,
          shown: selectCaptainConversation(priorUnanswered, captain),
          sending: false,
          working: false,
          counts: emptyCounts,
        },
        mSource,
      ),
    ).toEqual({ kind: "unanswered" });

    const autoCompacted = [userMessage(1, run1, 1, "ship the release"), compactionItem(2, run1, 2)];
    expect(
      captainStatus(
        {
          rows: autoCompacted,
          shown: selectCaptainConversation(autoCompacted, captain),
          sending: false,
          working: false,
          counts: emptyCounts,
        },
        mSource,
      ),
    ).toEqual({ kind: "unanswered" });
  });
});
