import type {
  ComposerContextId,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { VOICE_TRANSCRIPTION_PENDING_MARKER } from "@t3tools/contracts/fork/voiceTranscription";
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

function makeSilentWavUrl(durationSeconds: number): string {
  const sampleRate = 16_000;
  const sampleCount = sampleRate * durationSeconds;
  const dataBytes = sampleCount * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);
  return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}

it("keeps active audio playback running without interruption when transcription completes", async () => {
  const wavUrl = makeSilentWavUrl(10);
  const playableFile: ChatFileAttachment = {
    ...voiceFile,
    sizeBytes: 320_044,
    downloadable: false,
    previewUrl: wavUrl,
  };
  try {
    await using screen = await render(
      <ChatVoiceMessageBody
        environmentId={environmentId}
        threadId={threadId}
        messageId={messageId}
        text="[Voice](t3-context://v1/file/file_voice_1)"
        context={voiceContext}
        voiceTranscripts={{
          [playableFile.id]: {
            status: "pending",
            updatedAt: "2026-12-20T01:00:00.000Z",
          },
        }}
        attachments={[playableFile]}
        canRetry
        bubbleVariant
        renderText={(value) => <p>{value}</p>}
      />,
    );

    const playButton = page.getByRole("button", { name: "Play recording" });
    await expect.element(playButton).toBeEnabled();
    await userEvent.click(playButton);
    await expect.element(page.getByRole("button", { name: "Pause recording" })).toBeVisible();

    const audio = screen.container.querySelector("audio");
    expect(audio).not.toBeNull();
    audio!.currentTime = 3;

    await screen.rerender(
      <ChatVoiceMessageBody
        environmentId={environmentId}
        threadId={threadId}
        messageId={messageId}
        text="[Voice](t3-context://v1/file/file_voice_1)"
        context={voiceContext}
        voiceTranscripts={{
          [playableFile.id]: {
            status: "completed",
            transcript: "Transcript arrived mid-playback",
            updatedAt: "2026-12-20T01:00:05.000Z",
          },
        }}
        attachments={[playableFile]}
        canRetry
        bubbleVariant={false}
        renderText={(value) => <p>{value}</p>}
      />,
    );

    await expect.element(page.getByText("Transcript arrived mid-playback")).toBeVisible();
    expect(audio!.isConnected).toBe(true);
    expect(audio!.paused).toBe(false);
    expect(audio!.currentTime).toBeGreaterThanOrEqual(3);

    await userEvent.click(page.getByRole("button", { name: "Pause recording" }));
    expect(audio!.isConnected).toBe(true);

    await userEvent.click(page.getByRole("button", { name: "Hide original voice audio" }));
    expect(
      screen.container.querySelector(`[data-voice-transcript-player="${playableFile.id}"]`),
    ).toBeNull();
  } finally {
    URL.revokeObjectURL(wavUrl);
  }
});

it("renders pending audio player, in-place completed transcript with waveform replay toggle, and failed retry control", async () => {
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
  const replayButton = page.getByRole("button", { name: "Play original voice audio" });
  await expect.element(replayButton).toBeVisible();
  expect(screen.container.querySelector("svg.lucide-audio-lines")).not.toBeNull();
  expect(screen.container.querySelector("svg.lucide-mic")).toBeNull();
  expect(
    screen.container.querySelector(`[data-voice-transcript-player="${voiceFile.id}"]`),
  ).toBeNull();

  await userEvent.click(replayButton);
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
