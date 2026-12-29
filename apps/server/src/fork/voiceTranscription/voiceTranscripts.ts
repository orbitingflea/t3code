import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  VoiceMessageTranscriptApplyOutcome,
  VoiceMessageTranscriptEntry,
  VoiceMessageTranscripts,
} from "@t3tools/contracts/fork/voiceTranscription";
import { isChatVoiceAttachment } from "@t3tools/shared/fork/voiceTranscription";
import {
  type Clip,
  clipFailed,
  clipResumed,
  clipRetried,
  clipTranscribed,
} from "@t3tools/voice-delivery";
import * as DateTime from "effect/DateTime";

const toIso = (epochMillis: number) => DateTime.formatIso(DateTime.makeUnsafe(epochMillis));

export const voiceClip = (entry: VoiceMessageTranscriptEntry | undefined): Clip =>
  entry === undefined
    ? { status: "missing", at: 0 }
    : { status: entry.status, at: Date.parse(entry.updatedAt) || 0 };

/** `attempt` is the pending entry's `updatedAt` when its transcription began. */
export function applyVoiceTranscriptOutcome(input: {
  readonly voiceTranscripts: VoiceMessageTranscripts | undefined;
  readonly attachmentId: string;
  readonly attempt: string;
  readonly outcome: VoiceMessageTranscriptApplyOutcome;
  readonly now: number;
}): VoiceMessageTranscripts | null {
  const { voiceTranscripts, attachmentId, attempt, outcome, now } = input;
  const clip = voiceClip(voiceTranscripts?.[attachmentId]);
  const next =
    outcome.status === "completed"
      ? clipTranscribed(clip, now)
      : clipFailed(clip, Date.parse(attempt), now);
  if (next.status === clip.status) return null;
  return { ...voiceTranscripts, [attachmentId]: { ...outcome, updatedAt: toIso(next.at) } };
}

const restartVoiceTranscripts = (
  voiceTranscripts: VoiceMessageTranscripts | undefined,
  attachments: ReadonlyArray<ChatAttachment> | undefined,
  restart: (clip: Clip, attachmentId: string) => Clip,
): VoiceMessageTranscripts | null => {
  const ids = new Set<string>(Object.keys(voiceTranscripts ?? {}));
  for (const attachment of attachments ?? []) {
    if (isChatVoiceAttachment(attachment)) ids.add(attachment.id);
  }
  const restarted = [...ids].flatMap((id) => {
    const clip = voiceClip(voiceTranscripts?.[id]);
    const next = restart(clip, id);
    return next.status === clip.status && next.at === clip.at
      ? []
      : [[id, { status: "pending" as const, updatedAt: toIso(next.at) }] as const];
  });
  return restarted.length === 0 ? null : { ...voiceTranscripts, ...Object.fromEntries(restarted) };
};

export const ensureVoiceTranscripts = (input: {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly voiceTranscripts: VoiceMessageTranscripts | undefined;
  readonly now: number;
}): VoiceMessageTranscripts | null =>
  restartVoiceTranscripts(input.voiceTranscripts, input.attachments, (clip) =>
    clip.status === "missing" ? clipRetried(clip, input.now) : clip,
  );

export const retryVoiceTranscripts = (input: {
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly voiceTranscripts: VoiceMessageTranscripts | undefined;
  readonly attachmentId?: string | undefined;
  readonly now: number;
}): VoiceMessageTranscripts | null =>
  restartVoiceTranscripts(input.voiceTranscripts, input.attachments, (clip, id) =>
    input.attachmentId === undefined || id === input.attachmentId
      ? clipRetried(clip, input.now)
      : clip,
  );

/** Transcribes again what is missing, failed, or stale-pending before the run was resumed. */
export const resumeVoiceTranscripts = (input: {
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly voiceTranscripts: VoiceMessageTranscripts | undefined;
  readonly resumedAt: number;
  readonly now: number;
}): VoiceMessageTranscripts | null =>
  restartVoiceTranscripts(input.voiceTranscripts, input.attachments, (clip) =>
    clipResumed(clip, input.resumedAt, input.now),
  );
