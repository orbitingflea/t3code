import {
  ChatAttachmentId,
  EnvironmentId,
  MessageId,
  ThreadId,
  type ChatFileAttachment,
  type VoiceTranscriptEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  partitionUserVoiceAudio,
  VoiceMessageAudioList,
  VoiceMessageTranscribedIndicator,
} from "./VoiceMessagePresentation";

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_ID = ThreadId.make("thread-1");
const MESSAGE_ID = MessageId.make("msg-1");

function makeVoiceFile(id: string, name = "Voice.wav"): ChatFileAttachment {
  return {
    type: "file",
    id: ChatAttachmentId.make(id),
    name,
    mimeType: "audio/wav",
    sizeBytes: 32_044,
  };
}

describe("VoiceMessagePresentation", () => {
  it("partitions pending/failed audio into visibleAudio and completed audio into transcribedAudio", () => {
    const pending = makeVoiceFile("att-pending", "Voice.wav");
    const completed = makeVoiceFile("att-done", "Voice 2.wav");
    const failed = makeVoiceFile("att-failed", "Voice 3.wav");
    const entries: ReadonlyArray<VoiceTranscriptEntry> = [
      {
        attachmentId: pending.id,
        fileName: pending.name,
        status: "pending",
        updatedAt: "2026-12-19T16:30:00.000Z",
      },
      {
        attachmentId: completed.id,
        fileName: completed.name,
        status: "completed",
        text: "Done text",
        updatedAt: "2026-12-19T16:30:05.000Z",
      },
      {
        attachmentId: failed.id,
        fileName: failed.name,
        status: "failed",
        error: "timeout",
        updatedAt: "2026-12-19T16:30:06.000Z",
      },
    ];

    const result = partitionUserVoiceAudio([pending, completed, failed], {
      type: "user_message",
      voiceTranscripts: entries,
    });
    expect(result.visibleAudio.map((file) => file.id)).toEqual([pending.id, failed.id]);
    expect(result.transcribedAudio.map((file) => file.id)).toEqual([completed.id]);
    expect(result.isAudioOnlyCandidate).toBe(false);
  });

  it("shows transcribing status on pending voice recordings and Retry button on failed ones", async () => {
    const pendingFile = makeVoiceFile("att-pending", "Voice.wav");
    const failedFile = makeVoiceFile("att-failed", "Voice 2.wav");
    const map = new Map<string, VoiceTranscriptEntry>([
      [
        pendingFile.id,
        {
          attachmentId: pendingFile.id,
          fileName: pendingFile.name,
          status: "pending",
          updatedAt: "2026-12-19T16:30:00.000Z",
        },
      ],
      [
        failedFile.id,
        {
          attachmentId: failedFile.id,
          fileName: failedFile.name,
          status: "failed",
          error: "network error",
          updatedAt: "2026-12-19T16:30:06.000Z",
        },
      ],
    ]);

    await using screen = await render(
      <VoiceMessageAudioList
        files={[pendingFile, failedFile]}
        transcriptByAttachmentId={map}
        audioOnly
        environmentId={ENV_ID}
        threadId={THREAD_ID}
        messageId={MESSAGE_ID}
        onFileOpen={() => {}}
      />,
    );

    expect(
      screen.container.querySelector('[data-voice-transcript-status="pending"]')?.textContent,
    ).toBe("Transcribing…");
    expect(
      screen.container.querySelector('[data-voice-transcript-status="failed"]')?.textContent,
    ).toContain("Transcription failed");
    await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
  });

  it("renders a compact microphone badge for completed transcripts and toggles original audio playback", async () => {
    const completedFile = makeVoiceFile("att-done", "Voice.wav");
    await using screen = await render(
      <VoiceMessageTranscribedIndicator
        files={[completedFile]}
        environmentId={ENV_ID}
        onFileOpen={() => {}}
      />,
    );

    expect(screen.container.querySelector('[data-voice-original-audio="true"]')).toBeNull();
    const button = screen.getByRole("button", { name: "Play original voice recording" });
    await expect.element(button).toBeVisible();

    await userEvent.click(button);
    expect(screen.container.querySelector('[data-voice-original-audio="true"]')).not.toBeNull();

    const hideButton = screen.getByRole("button", { name: "Hide original voice recording" });
    await userEvent.click(hideButton);
    expect(screen.container.querySelector('[data-voice-original-audio="true"]')).toBeNull();
  });
});
