import {
  ChatAttachmentId,
  EnvironmentId,
  ThreadId,
  TreeNodeId,
  type ScopedThreadRef,
  type TreeChatNode,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { TreeChatCard } from "./TreeChatCard";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-tree-voice"),
  threadId: ThreadId.make("thread-tree-voice"),
};

function makeVoiceNode(voice: NonNullable<TreeChatNode["voice"]>, text = ""): TreeChatNode {
  return {
    id: TreeNodeId.make("tc-voice-1"),
    threadId: threadRef.threadId,
    parents: [],
    role: "user",
    text,
    quote: null,
    sourceRunId: null,
    editedFromId: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    seq: 1,
    reactions: [],
    doneOverride: null,
    voice,
  };
}

const noop = () => undefined;
const noopAsync = async () => true;

it("renders pending, completed replay toggle, and failed retry controls on Tree voice cards", async () => {
  const baseVoice = {
    attachmentId: ChatAttachmentId.make(
      "thread-tree-voice-00000000-0000-4000-8000-000000000001-wav",
    ),
    fileName: "Voice-tree.wav",
    mimeType: "audio/wav",
    sizeBytes: 32_044,
    updatedAt: "2026-12-20T00:00:00.000Z",
  } as const;

  const renderCard = (node: TreeChatNode) => (
    <TreeChatCard
      node={node}
      threadRef={threadRef}
      x={0}
      y={0}
      width={380}
      focused
      compacted={false}
      unseen={false}
      doneState={{ done: false, autoDone: false, manualOverride: null }}
      resolved={false}
      dimResolved={false}
      composer={null}
      draft=""
      onFocus={noop}
      onOpenComposer={noop}
      onClearQuote={noop}
      onDraftChange={noop}
      onCloseComposer={noop}
      onSubmitReply={noopAsync}
      onSubmitEdit={noopAsync}
      onToggleReaction={noop}
      onToggleDone={noop}
      onHeightChange={noop}
    />
  );

  await using screen = await render(renderCard(makeVoiceNode({ ...baseVoice, status: "pending" })));

  await expect.element(page.getByText("Transcribing…")).toBeVisible();
  expect(document.querySelector("[data-voice-transcript-player]")).not.toBeNull();
  expect(document.querySelector('[data-slot="tree-chat-edit-trigger"]')).toBeNull();

  await screen.rerender(
    renderCard(
      makeVoiceNode({
        ...baseVoice,
        status: "completed",
        transcript: "Tree branch voice transcript ready",
        updatedAt: "2026-12-20T00:00:05.000Z",
      }),
    ),
  );

  await expect.element(page.getByText("Tree branch voice transcript ready")).toBeVisible();
  expect(document.querySelector("[data-voice-transcript-player]")).toBeNull();
  const playToggle = page.getByRole("button", { name: "Play original voice audio" });
  await expect.element(playToggle).toBeVisible();
  await playToggle.click();
  expect(document.querySelector("[data-voice-transcript-player]")).not.toBeNull();

  await screen.rerender(
    renderCard(
      makeVoiceNode({
        ...baseVoice,
        status: "failed",
        error: "Network timeout",
        updatedAt: "2026-12-20T00:00:06.000Z",
      }),
    ),
  );

  await expect.element(page.getByText("Transcription failed")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
});
