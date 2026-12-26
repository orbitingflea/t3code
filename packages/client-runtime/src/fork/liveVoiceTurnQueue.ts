import { MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  LiveVoiceChunkRole,
  LiveVoiceReplyMode,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import { type M, msg } from "gt-i18n";

import { scopedThreadKey, scopeThreadRef } from "../environment/index.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import type { LiveVoiceTarget } from "./liveVoiceTargetTracker.ts";

export interface LiveVoiceTurnQueueDeps<Target> {
  readonly randomUUID: () => string;
  readonly dispatchVoiceTurn: (input: {
    readonly target: Target;
    readonly messageId: MessageId;
    readonly wav: Uint8Array<ArrayBuffer> | null;
    readonly selectedText: string | undefined;
    readonly replyMode?: LiveVoiceReplyMode | undefined;
    readonly chunkRole?: LiveVoiceChunkRole | undefined;
    readonly utteranceId?: string | undefined;
    readonly precedingMessageIds?: ReadonlyArray<MessageId> | undefined;
  }) => Promise<void>;
  readonly attachUtteranceToDraft: (
    target: Target,
    wav: Uint8Array<ArrayBuffer>,
  ) => Promise<void> | void;
  readonly readSelectedText: (ownerKey: string, target?: Target) => string | undefined;
}

interface TurnQueueHost<Target> {
  readonly translate: M;
  readonly onReportError: (target: Target, message: string) => void;
  readonly onPendingChange: (queued: boolean) => void;
}

export class LiveVoiceTurnQueue<Target extends LiveVoiceTarget> {
  private readonly deps: LiveVoiceTurnQueueDeps<Target>;
  private readonly host: TurnQueueHost<Target>;
  private readonly sendChains = new Map<string, Promise<void>>();
  /** Messages sent for each unfinished split utterance, or "failed" once one could not be sent. */
  private readonly splitUtterances = new Map<string, ReadonlyArray<MessageId> | "failed">();
  private readonly queuedSplits = new Set<{ id: string; wav: Uint8Array<ArrayBuffer> }>();
  pendingSends = 0;

  constructor(deps: LiveVoiceTurnQueueDeps<Target>, host: TurnQueueHost<Target>) {
    this.deps = deps;
    this.host = host;
  }

  hasPendingFor(target: Target | null): boolean {
    return (
      target !== null &&
      this.sendChains.has(scopedThreadKey(scopeThreadRef(target.environmentId, target.threadId)))
    );
  }

  enqueue(
    target: Target,
    replyMode: LiveVoiceReplyMode,
    pcm: Float32Array | null,
    chunkRole?: LiveVoiceChunkRole,
    utteranceId?: string,
  ): void {
    const wav = pcm === null ? null : encodeSpeechWav(pcm);
    const selectedText = this.deps.readSelectedText(target.ownerKey, target);
    this.pendingSends += 1;
    this.host.onPendingChange(true);

    const clip =
      chunkRole === "preliminary" && utteranceId && wav ? { id: utteranceId, wav } : null;
    if (clip) this.queuedSplits.add(clip);
    const queueKey = scopedThreadKey(scopeThreadRef(target.environmentId, target.threadId));
    const prevChain = this.sendChains.get(queueKey) ?? Promise.resolve();
    const nextChain = prevChain
      .then(async () => {
        if (clip && !this.queuedSplits.delete(clip)) return;
        const preceding =
          utteranceId === undefined ? undefined : this.splitUtterances.get(utteranceId);
        if (utteranceId !== undefined && chunkRole === "final")
          this.splitUtterances.delete(utteranceId);
        if (preceding === "failed") {
          if (wav !== null) await this.attachDraft(target, wav);
          return;
        }
        const messageId = MessageId.make(this.deps.randomUUID());
        try {
          await this.deps.dispatchVoiceTurn({
            target,
            messageId,
            wav,
            selectedText,
            replyMode,
            ...(chunkRole === undefined ? {} : { chunkRole }),
            ...(utteranceId === undefined ? {} : { utteranceId }),
            ...(preceding === undefined ? {} : { precedingMessageIds: preceding }),
          });
          if (utteranceId !== undefined && chunkRole === "preliminary") {
            this.recordSplit(utteranceId, [...(preceding ?? []), messageId]);
          }
        } catch (error) {
          if (utteranceId !== undefined && chunkRole === "preliminary")
            this.recordSplit(utteranceId, "failed");
          let message = this.errorText(error, msg("Could not send live voice message."));
          if (wav !== null) {
            try {
              await this.deps.attachUtteranceToDraft(target, wav);
              message = `${message} ${this.host.translate(msg("Saved recording as a draft attachment."))}`;
            } catch (draftError) {
              message = `${message} ${this.errorText(draftError, msg("Could not save draft voice recording."))}`;
            }
          }
          this.host.onReportError(target, message);
        }
      })
      .finally(() => {
        if (this.sendChains.get(queueKey) === nextChain) this.sendChains.delete(queueKey);
        this.pendingSends = Math.max(0, this.pendingSends - 1);
        this.host.onPendingChange(false);
      });
    this.sendChains.set(queueKey, nextChain);
  }

  cancelUtterance(target: Target, utteranceId: string | null): void {
    if (utteranceId !== null) this.recordSplit(utteranceId, "failed");
    for (const clip of this.queuedSplits) {
      if (clip.id === utteranceId && this.queuedSplits.delete(clip))
        void this.attachDraft(target, clip.wav);
    }
  }

  async attachDraft(target: Target, wav: Uint8Array<ArrayBuffer>): Promise<void> {
    try {
      await this.deps.attachUtteranceToDraft(target, wav);
    } catch (error) {
      this.host.onReportError(
        target,
        this.errorText(error, msg("Could not save draft voice recording.")),
      );
    }
  }

  private errorText(error: unknown, fallback: string): string {
    return errorDisplayMessage(error, this.host.translate) ?? this.host.translate(fallback);
  }

  private recordSplit(utteranceId: string, state: ReadonlyArray<MessageId> | "failed"): void {
    if (this.splitUtterances.get(utteranceId) === "failed") return;
    this.splitUtterances.set(utteranceId, state);
    if (this.splitUtterances.size > 32) {
      const oldest = this.splitUtterances.keys().next().value;
      if (oldest !== undefined) this.splitUtterances.delete(oldest);
    }
  }
}
