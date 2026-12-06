import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { derive } from "../IdAllocator.ts";
import {
  makeSubagentConversationArtifacts,
  PROVIDER_STOP_REASON_SIGNAL,
  subagentResultForRun,
} from "../subagentProjection.ts";

const threadId = ThreadId.make("thread:chat-subagent-result");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;
const at = DateTime.makeUnsafe("2026-07-24T10:05:00.000Z");

function makeRun(overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run {
  const startedAt = DateTime.makeUnsafe("2026-07-24T10:00:00.000Z");
  return {
    id: RunId.make("run:chat-subagent-result-1"),
    threadId,
    ordinal: 1,
    providerInstanceId: instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("user:1"),
    rootNodeId: NodeId.make("root"),
    activeAttemptId: RunAttemptId.make("attempt:1"),
    status: "completed",
    requestedAt: startedAt,
    startedAt,
    completedAt: at,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

function makeAssistantArtifacts(
  runId: RunId,
  id: string,
  turnItemId: string,
  text: string,
  ordinal: number,
) {
  const artifacts = makeSubagentConversationArtifacts({
    messageId: MessageId.make(id),
    turnItemId: TurnItemId.make(turnItemId),
    threadId,
    rootNodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    role: "assistant",
    text,
    ordinal,
    now: at,
  });
  return {
    message: { ...artifacts.message, runId },
    turnItem: { ...artifacts.turnItem, runId },
  };
}

function makeStopNotice(runId: RunId, message: string): OrchestrationV2TurnItem {
  return {
    id: derive.runSignalTurnItem({ runId, signal: PROVIDER_STOP_REASON_SIGNAL }),
    threadId,
    runId,
    nodeId: NodeId.make("root"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 99,
    status: "completed",
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    type: "system_notice",
    message,
  };
}

function makeProviderTurn(run: OrchestrationV2Run, model: string): OrchestrationV2ProviderTurn {
  return {
    id: ProviderTurnId.make("provider-turn:1"),
    providerThreadId: ProviderThreadId.make("provider-thread:1"),
    nodeId: NodeId.make("root"),
    runAttemptId: run.activeAttemptId,
    nativeTurnRef: null,
    ordinal: 1,
    status: "completed",
    startedAt: at,
    completedAt: at,
    model,
  };
}

describe("chatReplyResultOfRun via subagentResultForRun", () => {
  it("formats stop notice and executed-model note without stray blank lines for attachment-only Chat replies", () => {
    const run = makeRun();
    const attachmentOnly = makeAssistantArtifacts(
      run.id,
      "chat-reply:att-1",
      "turn-item:chat-reply:att-1",
      "",
      1,
    );
    const stopNotice = makeStopNotice(run.id, "Stopped by provider limit.");
    const providerTurn = makeProviderTurn(run, "gpt-5.4-mini");

    const withNoticeOnly = subagentResultForRun(
      {
        runs: [run],
        providerTurns: [],
        messages: [attachmentOnly.message],
        turnItems: [attachmentOnly.turnItem, stopNotice],
      },
      run,
    );
    assert.equal(withNoticeOnly.text, "Stopped by provider limit.");
    assert.equal(withNoticeOnly.messageId, attachmentOnly.message.id);
    assert.equal(withNoticeOnly.turnItemId, attachmentOnly.turnItem.id);

    const withModelNoteOnly = subagentResultForRun(
      {
        runs: [run],
        providerTurns: [providerTurn],
        messages: [attachmentOnly.message],
        turnItems: [attachmentOnly.turnItem],
      },
      run,
    );
    assert.equal(
      withModelNoteOnly.text,
      "Requested model gpt-5.4; the provider reported running gpt-5.4-mini.",
    );

    const withBoth = subagentResultForRun(
      {
        runs: [run],
        providerTurns: [providerTurn],
        messages: [attachmentOnly.message],
        turnItems: [attachmentOnly.turnItem, stopNotice],
      },
      run,
    );
    assert.equal(
      withBoth.text,
      "Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\nStopped by provider limit.",
    );
  });

  it("includes non-empty Chat reply text before failure while ignoring private assistant text", () => {
    const run = makeRun({ status: "failed" });
    const published = makeAssistantArtifacts(
      run.id,
      "chat-reply:1",
      "turn-item:chat-reply:1",
      "Partial report.",
      1,
    );
    const rawPrivate = makeAssistantArtifacts(
      run.id,
      "raw-1",
      "turn-item:raw-1",
      "Private note.",
      2,
    );
    const errorItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("turn-item:err-1"),
      threadId,
      runId: run.id,
      nodeId: NodeId.make("root"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 3,
      status: "failed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "error",
      failure: {
        class: "provider_error",
        code: "provider_error",
        message: "Connection lost.",
        retryable: false,
      },
    };

    const result = subagentResultForRun(
      {
        runs: [run],
        providerTurns: [],
        messages: [published.message, rawPrivate.message],
        turnItems: [published.turnItem, rawPrivate.turnItem, errorItem],
      },
      run,
    );
    assert.equal(
      result.text,
      "Connection lost.\n\nLast assistant message before the run failed:\n\nPartial report.",
    );
    assert.equal(result.messageId, null);
    assert.equal(result.turnItemId, errorItem.id);
  });

  it("leaves non-Chat runs on the standard projection path", () => {
    const run = makeRun();
    const standard = makeAssistantArtifacts(run.id, "msg:1", "turn-item:msg:1", "Done.", 1);
    const providerTurn = makeProviderTurn(run, "gpt-5.4-mini");

    const result = subagentResultForRun(
      {
        runs: [run],
        providerTurns: [providerTurn],
        messages: [standard.message],
        turnItems: [standard.turnItem],
      },
      run,
    );
    assert.equal(
      result.text,
      "Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\nDone.",
    );
    assert.equal(result.messageId, standard.message.id);
    assert.equal(result.turnItemId, standard.turnItem.id);
  });
});
