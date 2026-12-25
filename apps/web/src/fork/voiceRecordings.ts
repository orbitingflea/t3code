import { insertInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import {
  inlineMarkdownUnitMarks,
  RICH_TEXT_DELIMITERS,
} from "@t3tools/client-runtime/composer-editor/rich-text";
import {
  VoiceTranscriptionError,
  voiceInputBlocksSubmission,
} from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@t3tools/contracts/chatAttachment";
import type { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  collectAssistantCitations,
  formatAssistantCitationHref,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import {
  collectComposerContextReferences,
  isInsideMarkdownCode,
} from "@t3tools/shared/composerContextReferences";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { msg, useGT, useMessages } from "gt-react";
import { useRef, type RefObject } from "react";
import {
  composerContextRecordsFromDraft,
  type ComposerDraftContextRecords,
} from "../components/composerContextPresentation";
import type { ComposerPromptEditorHandle } from "../components/ComposerPromptEditorTiptap";
import type { AssistantCitationOccurrence } from "../components/chat/assistantCitationCommentDismissal";
import { createComposerFileAttachment } from "../components/chat/composerAttachmentFiles";
import type { QueuedAttachmentContextBinding } from "../components/chat/composerContextUndo";
import { countPreparingComposerImages } from "../components/chat/preparingComposerImages";
import {
  attachmentContextIdsForRecord,
  isQueuedFileAttachment,
} from "../components/chat/queuedMessageEdit";
import { readQueuedRunEdit } from "../components/chat/useQueuedRunEdit";
import { recordingFile } from "../components/files/voiceWaveform";
import {
  type ComposerFileAttachment,
  type ComposerThreadTarget,
  composerTargetKey,
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
} from "../composerDraftStore";
import { useStableCallback } from "../hooks/useStableCallback";
import { releaseDraftAttachment } from "../lib/attachmentUploadQueue";
import { attachmentContextRecord, fileContextReference } from "../lib/composerContextRecords";
import { saveVoiceRecording } from "../lib/voiceRecordingStore";
import {
  findActiveVoiceInputSession,
  useActiveVoiceInputSession,
  useVoiceInputSessionSnapshot,
  type VoiceInputSession,
} from "../speech/voiceInputSession";
import {
  captureRecordingRemovalPlacement,
  restoreDraftFileOrder,
  restoreRecordingReferenceInPrompt,
  useRecordingUndo,
} from "./cancelledVoice";

function skipClosingMarkdownDelimiters(prompt: string, offset: number): number {
  const lineStart = prompt.lastIndexOf("\n", offset - 1) + 1;
  if (isInsideMarkdownCode(prompt, lineStart)) return offset;
  const nextNewline = prompt.indexOf("\n", offset);
  const lineEnd = nextNewline === -1 ? prompt.length : nextNewline;
  const line = prompt.slice(lineStart, lineEnd);
  const at = offset - lineStart;
  if (at <= 0 || at >= line.length) return offset;

  const chars = Array.from(line);
  for (const span of [
    ...collectAssistantCitations(line),
    ...collectComposerContextReferences(line),
  ]) {
    for (let index = span.start; index < span.end && index < chars.length; index += 1) {
      chars[index] = "\uFFFC";
    }
  }
  const marks = inlineMarkdownUnitMarks(chars.join(""));
  const beforeMarks = marks[at - 1] ?? [];
  if (beforeMarks.length === 0 || marks[at] !== null) return offset;
  let cursor = at;
  while (cursor < line.length && marks[cursor] === null) cursor += 1;
  const afterMarks = cursor < line.length ? (marks[cursor] ?? []) : [];
  const closedLen = beforeMarks
    .filter((mark) => !afterMarks.includes(mark))
    .reduce((sum, mark) => sum + RICH_TEXT_DELIMITERS[mark].length, 0);
  return offset + Math.min(closedLen, cursor - at);
}

/** The offset after `occurrence` and the recordings already beside it, or null once it is gone. */
export function assistantCitationRecordingOffset(
  prompt: string,
  occurrence: AssistantCitationOccurrence,
  records: ComposerDraftContextRecords,
): number | null {
  const matches = collectAssistantCitations(prompt).filter(
    (candidate) =>
      formatAssistantCitationHref(withAssistantCitationComment(candidate.citation, "")) ===
      occurrence.baseHref,
  );
  const match = matches.length === occurrence.count ? (matches[occurrence.index] ?? null) : null;
  if (!match) return null;
  let end = skipClosingMarkdownDelimiters(prompt, match.end);
  for (const reference of collectComposerContextReferences(prompt)) {
    if (reference.start < end) continue;
    const entry = records.get(reference.contextId);
    if (entry?.kind !== "file" || voiceMessageDuration(entry.record) === null) break;
    if (!/^ *$/.test(prompt.slice(end, reference.start))) break;
    end = skipClosingMarkdownDelimiters(prompt, reference.end);
  }
  return end;
}

function citationOwnerPrefix(ownerScope: string): string {
  return `${JSON.stringify(["citation", ownerScope]).slice(0, -1)},`;
}

export function useCitationVoiceSubmission(ownerScope: string) {
  const prefix = citationOwnerPrefix(ownerScope);
  const matchesScope = (ownerKey: string) => ownerKey.startsWith(prefix);
  const session = useActiveVoiceInputSession(matchesScope);
  const snapshot = useVoiceInputSessionSnapshot(session);
  const active = session !== null && voiceInputBlocksSubmission(snapshot.state);
  const preparing = session !== null && snapshot.state.phase === "preparing";
  const queuedSessionRef = useRef<VoiceInputSession | null>(null);

  const isActive = useStableCallback(() => {
    const live = findActiveVoiceInputSession((ownerKey) =>
      ownerKey.startsWith(citationOwnerPrefix(ownerScope)),
    );
    return live !== null && voiceInputBlocksSubmission(live.state);
  });

  const submitAfter = useStableCallback((onComplete: () => void): boolean => {
    const live = findActiveVoiceInputSession((ownerKey) =>
      ownerKey.startsWith(citationOwnerPrefix(ownerScope)),
    );
    if (!live || !voiceInputBlocksSubmission(live.state) || live.ownerKey === null) return false;
    if (
      live.state.phase === "preparing" ||
      (queuedSessionRef.current === live && live.getSnapshot().sendPending)
    ) {
      return true;
    }
    queuedSessionRef.current = live;
    const queued = live.queueSubmission(
      live.ownerKey,
      () => {
        if (queuedSessionRef.current === live) queuedSessionRef.current = null;
        onComplete();
      },
      { chain: true },
    );
    if (!queued) queuedSessionRef.current = null;
    return true;
  });

  return {
    active,
    preparing,
    sendPending: active && snapshot.sendPending,
    isActive,
    submitAfter,
  };
}

function throwAttachmentCapacityError(m: ReturnType<typeof useMessages>): never {
  throw new VoiceTranscriptionError({
    code: "unavailable",
    message: m(
      msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
    ),
  });
}

export function useComposerAudioAttachers(input: {
  readonly environmentId: EnvironmentId;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly composerContextRecords: ComposerDraftContextRecords;
  readonly pendingThreadImportsRef: RefObject<Map<string, number>>;
  readonly composerEditorRef: RefObject<ComposerPromptEditorHandle | null>;
  readonly readComposerSnapshot: () => { readonly value: string };
  readonly countReservedAttachments: () => number;
  readonly stageComposerAttachments: (
    files: File[],
    options?: {
      readonly insertion?:
        | ReturnType<ComposerPromptEditorHandle["captureAttachmentInsertion"]>
        | undefined;
    },
  ) => Promise<{ readonly staged: number }>;
}) {
  const gt = useGT();
  const m = useMessages();
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const addComposerDraftFiles = useComposerDraftStore((store) => store.addFiles);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);

  const attachRecordedAudio = async (
    wav: Uint8Array<ArrayBuffer>,
    stage: (file: File) => Promise<boolean> | boolean,
  ) => {
    const file = recordingFile(wav);
    if (!(await stage(file))) throw new Error(gt`Could not finish voice recording.`);
    saveVoiceRecording(file);
  };

  const attachLiveAudio = (
    wav: Uint8Array<ArrayBuffer>,
    citation: AssistantCitationOccurrence | null,
  ) =>
    attachRecordedAudio(wav, async (file) => {
      if (input.countReservedAttachments() >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        throwAttachmentCapacityError(m);
      }
      const offset =
        citation &&
        assistantCitationRecordingOffset(
          input.readComposerSnapshot().value,
          citation,
          input.composerContextRecords,
        );
      const insertion =
        offset === null
          ? undefined
          : input.composerEditorRef.current?.captureAttachmentInsertion(offset);
      const { staged } = await input
        .stageComposerAttachments([file], { insertion })
        .finally(() => insertion?.dispose());
      return staged > 0;
    });

  const attachStoredAudio = (
    wav: Uint8Array<ArrayBuffer>,
    citation: AssistantCitationOccurrence | null,
  ) =>
    attachRecordedAudio(wav, (file) => {
      const initialQueuedEdit = readQueuedRunEdit(input.composerDraftTarget);
      const live =
        resolveLiveComposerDraftTarget(input.composerDraftTarget) ??
        (initialQueuedEdit ? input.composerDraftTarget : null);
      if (live === null) return false;
      const queuedEdit = readQueuedRunEdit(live);
      const existingDraft = getComposerDraft(live);
      const liveKey = composerTargetKey(live);
      const reservedCount =
        (existingDraft?.images.length ?? 0) +
        (existingDraft?.files.length ?? 0) +
        countPreparingComposerImages(liveKey) +
        (input.pendingThreadImportsRef.current.get(liveKey) ?? 0) +
        (queuedEdit?.existingAttachments.length ?? 0);
      if (reservedCount >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        throwAttachmentCapacityError(m);
      }
      const attachment = createComposerFileAttachment(file);
      const { committedIds } = addComposerDraftFiles(live, [attachment], { allowDuplicates: true });
      const draft = getComposerDraft(live);
      if (committedIds.length === 0 || !draft) return false;
      const storedRecords = citation
        ? composerContextRecordsFromDraft({
            terminalContexts: draft.terminalContexts,
            files: draft.files,
            images: draft.images,
            existingAttachments: queuedEdit?.existingAttachments.map((existing) => ({
              attachment: existing,
              url: null,
              contextIds: attachmentContextIdsForRecord(queuedEdit.context, existing),
            })),
            environmentId: input.environmentId,
          })
        : null;
      const offset =
        citation && storedRecords
          ? assistantCitationRecordingOffset(draft.prompt, citation, storedRecords)
          : null;
      setComposerDraftPrompt(
        live,
        insertInlineContextReference(
          draft.prompt,
          offset ?? draft.prompt.length,
          fileContextReference(attachment),
        ).prompt,
      );
      return true;
    });

  return { attachLiveAudio, attachStoredAudio };
}

export function useComposerRecordingUndo(input: {
  readonly environmentId: EnvironmentId;
  readonly attachmentDraftTarget: ComposerThreadTarget;
  readonly attachmentTargetKey: string;
  readonly questionAttachmentTarget: string | null;
  readonly composerFiles: ReadonlyArray<ComposerFileAttachment>;
  readonly activeEditingQueuedAttachments: ReadonlyArray<{
    readonly attachment: ChatAttachment;
    readonly contextIds?: ReadonlyArray<ComposerContextId> | undefined;
  }> | null;
  readonly activeRemovedEditingQueuedAttachments:
    | ReadonlyArray<QueuedAttachmentContextBinding>
    | undefined;
  readonly isDictationDisabled: () => boolean;
  readonly isSendBusy: boolean;
  readonly composerSendHeld: boolean;
  readonly isEditorFrozen: () => boolean;
  readonly countReservedAttachments: () => number;
  readonly addComposerFilesToDraft: (
    files: ComposerFileAttachment[],
    options?: { readonly allowDuplicates?: boolean; readonly appendReference?: boolean },
  ) => { readonly committedIds: ReadonlyArray<string> };
  readonly setPrompt: (nextPrompt: string) => void;
  readonly onRemoveEditingQueuedAttachment: (attachmentId: string) => void;
  readonly onRestoreEditingQueuedAttachment: ((attachment: ChatAttachment) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);

  const undoRemovedRecording = useRecordingUndo({
    key: input.attachmentTargetKey,
    environmentId: input.environmentId,
    resolveKey: () =>
      composerTargetKey(
        resolveLiveComposerDraftTarget(input.attachmentDraftTarget) ?? input.attachmentDraftTarget,
      ),
    restore: async (file, placement) => {
      if (input.isDictationDisabled()) throw new Error(gt`This draft is no longer available.`);
      if (input.isSendBusy || input.composerSendHeld || input.isEditorFrozen()) {
        throw new Error(m(msg("Still sending your previous message.")));
      }
      const queued = input.activeEditingQueuedAttachments ?? [];
      if (
        input.composerFiles.some((entry) => entry.id === file.id) ||
        queued.some((entry) => entry.attachment.id === file.id)
      )
        return;
      if (input.countReservedAttachments() >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        throwAttachmentCapacityError(m);
      }
      if ("file" in file) {
        const { committedIds } = input.addComposerFilesToDraft([file], {
          allowDuplicates: true,
          appendReference: false,
        });
        if (!committedIds.includes(file.id)) throw new Error(gt`Could not finish voice recording.`);
        restoreDraftFileOrder(input.attachmentDraftTarget, file.id, placement);
        if (input.questionAttachmentTarget === null) {
          const currentPrompt = getComposerDraft(input.attachmentDraftTarget)?.prompt ?? "";
          input.setPrompt(
            restoreRecordingReferenceInPrompt(currentPrompt, fileContextReference(file), placement),
          );
        }
        return;
      }
      const removed = input.activeRemovedEditingQueuedAttachments?.find(
        (entry) => entry.attachment.id === file.id,
      );
      if (!removed || !input.onRestoreEditingQueuedAttachment)
        throw new Error(gt`This draft is no longer available.`);
      input.onRestoreEditingQueuedAttachment(file);
      const contextId = removed.contextIds[0];
      if (contextId) {
        const reference = attachmentContextRecord({
          attachment: file,
          attachmentId: file.id,
          contextId,
        });
        input.setPrompt(
          restoreRecordingReferenceInPrompt(
            getComposerDraft(input.attachmentDraftTarget)?.prompt ?? "",
            reference,
            placement,
          ),
        );
      }
    },
  });

  const offerDraftRecordingUndo = (
    file: ComposerFileAttachment,
    options?: {
      readonly discard?: (() => void) | undefined;
      readonly promptBefore?: string | undefined;
      readonly promptAfter?: string | undefined;
    },
  ) => {
    const draft = getComposerDraft(input.attachmentDraftTarget);
    const promptBefore = options?.promptBefore ?? draft?.prompt ?? "";
    const placement = captureRecordingRemovalPlacement({
      prompt: promptBefore,
      promptAfter: options?.promptAfter,
      contextIds: [fileContextReference(file).contextId],
      files: draft?.files ?? input.composerFiles,
      fileId: file.id,
    });
    undoRemovedRecording(file, {
      discard: options?.discard,
      placement,
    });
  };

  const removeDraftRecording = (file: ComposerFileAttachment) => {
    offerDraftRecordingUndo(file, { discard: () => releaseDraftAttachment(file) });
  };

  const removeEditorDraftRecording = (
    file: ComposerFileAttachment,
    promptBefore: string,
    promptAfter: string,
  ) => {
    offerDraftRecordingUndo(file, { promptBefore, promptAfter });
  };

  const removeQueuedAttachment = (id: string, promptBefore?: string, promptAfter?: string) => {
    const entry = input.activeEditingQueuedAttachments?.find(
      (candidate) => candidate.attachment.id === id,
    );
    const file = entry?.attachment;
    if (file && isQueuedFileAttachment(file) && voiceMessageDuration(file) !== null) {
      const prompt = promptBefore ?? getComposerDraft(input.attachmentDraftTarget)?.prompt ?? "";
      const placement = captureRecordingRemovalPlacement({
        prompt,
        promptAfter,
        contextIds: entry.contextIds ?? [],
      });
      undoRemovedRecording(file, { placement });
    }
    input.onRemoveEditingQueuedAttachment(id);
  };

  return {
    removeDraftRecording,
    removeEditorDraftRecording,
    removeQueuedAttachment,
  };
}
