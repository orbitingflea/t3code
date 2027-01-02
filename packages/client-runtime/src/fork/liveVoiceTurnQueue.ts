import { MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  LiveVoiceChunkRole,
  LiveVoiceReplyMode,
  LiveVoiceScreenView,
  LiveVoiceSelection,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type M, msg } from "gt-i18n";

import { scopedThreadKey, scopeThreadRef } from "../environment/index.ts";
import { errorDisplayMessage } from "../errors/translatable.ts";
import type { PreparedLiveVoiceSelections } from "./liveVoiceSelectionTracker.ts";
import type { LiveVoiceTarget } from "./liveVoiceTargetTracker.ts";

/** From the moment a turn is queued. Longer than a message dispatch may take on its own. */
const SEND_TIMEOUT_MS = 90_000;
const nowMs = () => Effect.runSync(Clock.currentTimeMillis);

export interface LiveVoiceTurnQueueDeps<Target> {
  readonly randomUUID: () => string;
  readonly dispatchVoiceTurn: (input: {
    readonly target: Target;
    readonly messageId: MessageId;
    readonly wav: Uint8Array<ArrayBuffer> | null;
    /** What the user selected on screen around this speech, in order. */
    readonly selections: ReadonlyArray<LiveVoiceSelection>;
    /** What the chat showed on screen during this speech, in order. */
    readonly screen: ReadonlyArray<LiveVoiceScreenView>;
    readonly replyMode?: LiveVoiceReplyMode | undefined;
    readonly fastAgent?: boolean | undefined;
    readonly chunkRole?: LiveVoiceChunkRole | undefined;
    readonly utteranceId?: string | undefined;
    readonly precedingMessageIds?: ReadonlyArray<MessageId> | undefined;
    /** Aborts once the turn's time is up. Its recording becomes a draft, so it must not be sent. */
    readonly signal: AbortSignal;
  }) => Promise<void>;
  readonly attachUtteranceToDraft: (
    target: Target,
    wav: Uint8Array<ArrayBuffer>,
  ) => Promise<void> | void;
}

/** What the user had on screen around one recording. */
export interface LiveVoiceOnScreen {
  readonly selections: PreparedLiveVoiceSelections;
  readonly screen: ReadonlyArray<LiveVoiceScreenView>;
}

interface TurnQueueHost<Target> {
  readonly translate: M;
  readonly onReportError: (target: Target, message: string) => void;
  readonly onPendingChange: () => void;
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
    { selections: preparedSelections, screen }: LiveVoiceOnScreen,
    chunkRole?: LiveVoiceChunkRole,
    utteranceId?: string,
    fastAgent?: boolean,
  ): void {
    const wav = pcm === null ? null : encodeSpeechWav(pcm);
    const deadline = nowMs() + SEND_TIMEOUT_MS;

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
        const { selections, markSent } = preparedSelections.resolve();
        try {
          const sent = await Effect.runPromise(
            Effect.promise((signal) =>
              this.deps.dispatchVoiceTurn({
                target,
                messageId,
                wav,
                selections,
                screen,
                replyMode,
                ...(fastAgent === true ? { fastAgent: true } : {}),
                ...(chunkRole === undefined ? {} : { chunkRole }),
                ...(utteranceId === undefined ? {} : { utteranceId }),
                ...(preceding === undefined ? {} : { precedingMessageIds: preceding }),
                signal,
              }),
            ).pipe(Effect.timeoutOption(Math.max(0, deadline - nowMs()))),
          );
          if (Option.isNone(sent)) {
            throw new Error(
              this.host.translate(msg("Live voice message was not confirmed in time.")),
            );
          }
          markSent();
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
        this.host.onPendingChange();
      });
    this.sendChains.set(queueKey, nextChain);
    this.pendingSends += 1;
    this.host.onPendingChange();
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
