import {
  ChatAttachmentId,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  ThreadId,
  VOICE_TRANSCRIPTION_PENDING_MARKER,
  type ChatFileAttachment,
  type VoiceTranscriptEntry,
} from "@t3tools/contracts";
import {
  restorePendingVoiceContextTokens,
  stripPendingVoiceSpans,
} from "@t3tools/shared/fork/voiceMessageSpans";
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
        start: 0,
        end: 10,
        updatedAt: "2026-12-19T16:30:00.000Z",
      },
      {
        attachmentId: completed.id,
        fileName: completed.name,
        status: "completed",
        start: 11,
        end: 20,
        updatedAt: "2026-12-19T16:30:05.000Z",
      },
      {
        attachmentId: failed.id,
        fileName: failed.name,
        status: "failed",
        start: 21,
        end: 30,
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
          start: 0,
          end: 10,
          updatedAt: "2026-12-19T16:30:00.000Z",
        },
      ],
      [
        failedFile.id,
        {
          attachmentId: failedFile.id,
          fileName: failedFile.name,
          status: "failed",
          start: 11,
          end: 20,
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

  it("strips pending spans for timeline bubbles and restores voice tokens for queued edit", () => {
    const file = makeVoiceFile("att-q1", "Voice.wav");
    const prefix = "🎵 Before ";
    const text = `${prefix}${VOICE_TRANSCRIPTION_PENDING_MARKER} after`;
    const start = Array.from(prefix).length;
    const end = start + Array.from(VOICE_TRANSCRIPTION_PENDING_MARKER).length;
    const entries: ReadonlyArray<VoiceTranscriptEntry> = [
      {
        attachmentId: file.id,
        fileName: file.name,
        status: "pending",
        start,
        end,
        updatedAt: "2026-12-19T16:30:00.000Z",
      },
    ];
    expect(stripPendingVoiceSpans(text, entries)).toBe("🎵 Before after");
    expect(
      restorePendingVoiceContextTokens({
        text,
        voiceTranscripts: entries,
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "file",
              label: "Voice",
              contextId: ComposerContextId.make("ctx-q1"),
              attachmentId: file.id,
              name: file.name,
              mimeType: file.mimeType,
              sizeBytes: file.sizeBytes,
            },
          ],
        },
      }),
    ).toBe("🎵 Before [Voice](t3-context://v1/file/ctx-q1) after");
  });
});
