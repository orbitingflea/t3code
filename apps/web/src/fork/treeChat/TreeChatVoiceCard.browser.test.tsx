import {
  ChatAttachmentId,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  TreeNodeId,
  type ScopedThreadRef,
  type TreeChatNode,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerSpeechControls } from "../../components/chat/ComposerSpeechButton";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { TreeChatCard } from "./TreeChatCard";
import { TreeChatComposerFields } from "./TreeChatVoiceComposerControl";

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

function VoiceComposerHarness(props: {
  readonly draft: string;
  readonly submitting?: boolean;
  readonly withVoice?: boolean;
  readonly onClose: () => void;
  readonly onSubmitText: () => Promise<boolean>;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  return (
    <TreeChatComposerFields
      textareaRef={textareaRef}
      draft={props.draft}
      rows={2}
      placeholder="Reply..."
      inputSlot="tree-chat-composer-input"
      submitSlot="tree-chat-composer-submit"
      submitLabel="Send"
      textareaClassName="min-h-[2lh]"
      submitting={props.submitting ?? false}
      voice={
        props.withVoice === false
          ? undefined
          : {
              threadRef,
              ownerKey: "tree-chat-reply:test",
              onSubmitVoice: noopAsync,
            }
      }
      onDraftChange={noop}
      onClose={props.onClose}
      onSubmitText={props.onSubmitText}
    />
  );
}

it("sends raw-audio Tree Chat recordings from Send/Enter, replaces Stop with Discard, and preserves Stop action for dictation", async () => {
  const providerInstanceId = ProviderInstanceId.make("provider-audio");
  const modelSlug = "audio-model";
  const previousRawAudio = window.localStorage.getItem("t3code:voice-raw-audio:v1");
  window.localStorage.setItem("t3code:voice-raw-audio:v1", "true");

  const audioCtx = new AudioContext();
  const oscillator = audioCtx.createOscillator();
  const destination = audioCtx.createMediaStreamDestination();
  oscillator.connect(destination);
  oscillator.start();

  const restoreRawAudio = {
    [Symbol.dispose]() {
      oscillator.stop();
      void audioCtx.close();
      if (previousRawAudio === null) {
        window.localStorage.removeItem("t3code:voice-raw-audio:v1");
      } else {
        window.localStorage.setItem("t3code:voice-raw-audio:v1", previousRawAudio);
      }
    },
  };
  using _cleanup = restoreRawAudio;

  using _providers = vi.spyOn(serverEnvironment, "providersValueAtom").mockReturnValue(
    Atom.make([
      {
        instanceId: providerInstanceId,
        provider: "codex",
        driver: "codex",
        displayName: "Audio Provider",
        status: "ready",
        models: [
          {
            slug: modelSlug,
            name: "Audio Model",
            supportsAudioInput: true,
          },
        ],
      },
    ]) as unknown as ReturnType<typeof serverEnvironment.providersValueAtom>,
  );

  using _threadShell = vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(
    Atom.make({
      id: threadRef.threadId,
      providerInstanceId,
      modelSelection: {
        instanceId: providerInstanceId,
        model: modelSlug,
      },
    }) as unknown as ReturnType<typeof environmentThreadShells.quietThreadShellAtom>,
  );

  using _getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockImplementation(async () => destination.stream.clone());

  const onClose = vi.fn();
  const onSubmitText = vi.fn(async () => true);

  await using screen = await render(
    <VoiceComposerHarness draft="" onClose={onClose} onSubmitText={onSubmitText} />,
  );

  const recordButton = screen.getByRole("button", { name: "Record audio" });
  const sendButton = screen.getByRole("button", { name: "Send" });
  const input = screen.getByPlaceholder("Reply...");
  await expect.element(recordButton).toBeVisible();
  await expect.element(sendButton).toBeDisabled();

  await recordButton.click();
  const discardButton = screen.getByRole("button", { name: "Discard recording" });
  await expect.element(discardButton).toBeVisible();
  expect(screen.getByRole("button", { name: "Stop voice input" }).query()).toBeNull();
  await expect.element(sendButton).toBeEnabled();

  await discardButton.click();
  await expect.element(recordButton).toBeVisible();
  await expect.element(sendButton).toBeDisabled();
  expect(onClose).not.toHaveBeenCalled();

  await recordButton.click();
  await expect.element(discardButton).toBeVisible();
  await input.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(recordButton).toBeVisible();
  expect(onClose).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledTimes(1);

  await recordButton.click();
  await expect.element(discardButton).toBeVisible();
  await screen.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(recordButton).toBeVisible();
  expect(onClose).toHaveBeenCalledTimes(2);

  await recordButton.click();
  await expect.element(discardButton).toBeVisible();
  await sendButton.click();
  await expect.element(discardButton).not.toBeInTheDocument();
  expect(onSubmitText).not.toHaveBeenCalled();

  const dismissError = screen.getByRole("button", { name: "Dismiss voice input error" });
  await expect.element(dismissError).toBeVisible();
  await dismissError.click();
  await expect.element(recordButton).toBeVisible();

  await recordButton.click();
  await expect.element(discardButton).toBeVisible();
  await input.click();
  await userEvent.keyboard("{Enter}");
  await expect.element(discardButton).not.toBeInTheDocument();
  expect(onSubmitText).not.toHaveBeenCalled();

  await expect.element(dismissError).toBeVisible();
  await dismissError.click();

  const onStop = vi.fn();
  const onCancel = vi.fn();
  await using controlsScreen = await render(
    <ComposerSpeechControls
      size="compact"
      state={{ phase: "recording", error: null, errorAction: null }}
      onStart={noop}
      onStop={onStop}
      onCancel={onCancel}
      onSkipPostProcessing={noop}
    />,
  );
  const stopButton = controlsScreen.getByRole("button", { name: "Stop voice input" });
  await expect.element(stopButton).toBeVisible();
  await stopButton.click();
  expect(onStop).toHaveBeenCalledTimes(1);
  expect(onCancel).not.toHaveBeenCalled();
});
