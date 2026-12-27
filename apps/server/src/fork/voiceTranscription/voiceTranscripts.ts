import type {
  VoiceMessageTranscriptApplyOutcome,
  VoiceMessageTranscriptEntry,
  VoiceMessageTranscripts,
} from "@t3tools/contracts/fork/voiceTranscription";
import { type Clip, clipFailed, clipRetried, clipTranscribed } from "@t3tools/voice-delivery";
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

export function retryVoiceTranscripts(input: {
  readonly voiceTranscripts: VoiceMessageTranscripts | undefined;
  readonly attachmentId?: string | undefined;
  readonly now: number;
}): VoiceMessageTranscripts | null {
  const retried = Object.entries(input.voiceTranscripts ?? {}).flatMap(([id, entry]) => {
    if (input.attachmentId !== undefined && id !== input.attachmentId) return [];
    const clip = voiceClip(entry);
    const next = clipRetried(clip, input.now);
    return next.at === clip.at
      ? []
      : [[id, { status: "pending" as const, updatedAt: toIso(next.at) }] as const];
  });
  return retried.length === 0
    ? null
    : { ...input.voiceTranscripts, ...Object.fromEntries(retried) };
}
