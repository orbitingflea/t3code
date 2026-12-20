import {
  type ComposerContextId,
  EnvironmentId,
  MessageId,
  type OrchestrationMessageContext,
  ThreadId,
  VOICE_TRANSCRIPTION_PENDING_MARKER,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import type { ChatFileAttachment } from "~/types";
import { ChatVoiceMessageBody } from "./ChatVoiceMessageBody";

const environmentId = EnvironmentId.make("voice-ui-test");
const threadId = ThreadId.make("thread-voice-ui");
const messageId = MessageId.make("msg-voice-ui");

const voiceFile: ChatFileAttachment = {
  type: "file",
  id: "att-voice-1",
  name: "Voice.wav",
  mimeType: "audio/wav",
  sizeBytes: 32_044,
};

const voiceContext: OrchestrationMessageContext = {
  version: 1,
  records: [
    {
      version: 1,
      kind: "file",
      contextId: "file_voice_1" as ComposerContextId,
      label: "Voice",
      attachmentId: voiceFile.id,
      name: voiceFile.name,
      mimeType: voiceFile.mimeType,
      sizeBytes: voiceFile.sizeBytes,
    },
  ],
};

it("renders pending audio player, in-place completed transcript with mic replay toggle, and failed retry control", async () => {
  await using screen = await render(
    <ChatVoiceMessageBody
      environmentId={environmentId}
      threadId={threadId}
      messageId={messageId}
      text="[Voice](t3-context://v1/file/file_voice_1)"
      context={voiceContext}
      voiceTranscripts={{
        [voiceFile.id]: {
          status: "pending",
          updatedAt: "2026-12-20T01:00:00.000Z",
        },
      }}
      attachments={[voiceFile]}
      canRetry
      bubbleVariant
      onFileOpen={() => undefined}
      renderText={(value) => <p>{value}</p>}
    />,
  );

  await expect.element(page.getByText("Transcribing…")).toBeVisible();
  expect(screen.container.textContent).not.toContain(VOICE_TRANSCRIPTION_PENDING_MARKER);

  const transcript = "Transcribed voice note";
  await screen.rerender(
    <ChatVoiceMessageBody
      environmentId={environmentId}
      threadId={threadId}
      messageId={messageId}
      text="Before: [Voice](t3-context://v1/file/file_voice_1)"
      context={voiceContext}
      voiceTranscripts={{
        [voiceFile.id]: {
          status: "completed",
          transcript,
          updatedAt: "2026-12-20T01:00:05.000Z",
        },
      }}
      attachments={[voiceFile]}
      canRetry
      bubbleVariant={false}
      onFileOpen={() => undefined}
      renderText={(value) => <p>{value}</p>}
    />,
  );

  await expect.element(page.getByText("Before:")).toBeVisible();
  await expect.element(page.getByText(transcript)).toBeVisible();
  const micButton = page.getByRole("button", { name: "Play original voice audio" });
  await expect.element(micButton).toBeVisible();
  expect(
    screen.container.querySelector(`[data-voice-transcript-player="${voiceFile.id}"]`),
  ).toBeNull();

  await userEvent.click(micButton);
  expect(
    screen.container.querySelector(`[data-voice-transcript-player="${voiceFile.id}"]`),
  ).not.toBeNull();

  await screen.rerender(
    <ChatVoiceMessageBody
      environmentId={environmentId}
      threadId={threadId}
      messageId={messageId}
      text="[Voice](t3-context://v1/file/file_voice_1)"
      context={voiceContext}
      voiceTranscripts={{
        [voiceFile.id]: {
          status: "failed",
          error: "provider error",
          updatedAt: "2026-12-20T01:00:10.000Z",
        },
      }}
      attachments={[voiceFile]}
      canRetry
      bubbleVariant={false}
      onFileOpen={() => undefined}
      renderText={(value) => <p>{value}</p>}
    />,
  );

  await expect.element(page.getByText("Transcription failed")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Retry" })).toBeVisible();
});
