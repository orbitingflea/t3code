import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  collectInlineContextIds,
  type ComposerContextReference,
  ensureInlineContextReferences,
  insertInlineContextReference,
  removeInlineContextReference,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { getMessages, msg } from "gt-react";
import { useLayoutEffect } from "react";
import { toastManager } from "../components/ui/toast";
import {
  type ComposerFileAttachment,
  type ComposerThreadTarget,
  composerTargetKey,
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
} from "../composerDraftStore";
import { useStableCallback } from "../hooks/useStableCallback";

export const RAW_AUDIO_ESCAPE_HINT = "Esc saves the recording to your draft";

type Recording = ComposerFileAttachment | ChatFileAttachment;

export interface RecordingPlacement {
  readonly promptOffset: number | null;
  readonly promptAfter: string | null;
  readonly adjacentBeforeContextId: string | null;
  readonly adjacentAfterContextId: string | null;
  readonly fileIndex: number | null;
  readonly followingFileIds: ReadonlyArray<string>;
}

type RecordingOwner = {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly restore: (recording: Recording, placement?: RecordingPlacement) => Promise<void>;
};

type ActiveNotice = {
  readonly noticeKey: string;
  readonly recording: Recording;
  readonly discard: (() => void) | undefined;
  restoring: boolean;
  superseded: boolean;
  toastId: string | null;
};

const editors = new Set<RecordingOwner>();
const activeNotices = new Map<string, ActiveNotice>();
let draftStoreUnsubscribe: (() => void) | null = null;

function isDraftFileLive(fileId: string): boolean {
  const drafts = useComposerDraftStore.getState().draftsByThreadKey;
  return Object.values(drafts).some((draft) => draft.files.some((file) => file.id === fileId));
}

function syncDraftStoreSubscription(): void {
  if (activeNotices.size === 0) {
    draftStoreUnsubscribe?.();
    draftStoreUnsubscribe = null;
    return;
  }
  if (draftStoreUnsubscribe !== null) return;
  draftStoreUnsubscribe = useComposerDraftStore.subscribe(() => {
    for (const notice of activeNotices.values()) {
      if (
        notice.restoring ||
        notice.superseded ||
        notice.toastId === null ||
        !("file" in notice.recording)
      ) {
        continue;
      }
      if (!isDraftFileLive(notice.recording.id)) continue;
      notice.superseded = true;
      activeNotices.delete(notice.noticeKey);
      toastManager.close(notice.toastId);
    }
    syncDraftStoreSubscription();
  });
}

function snapOutsideInlineTokens(prompt: string, offset: number): number {
  const spans = [...collectComposerContextReferences(prompt), ...collectAssistantCitations(prompt)];
  for (const span of spans) {
    if (span.start < offset && offset < span.end) {
      return offset - span.start <= span.end - offset ? span.start : span.end;
    }
  }
  return offset;
}

export function captureRecordingRemovalPlacement(input: {
  readonly prompt: string;
  readonly promptAfter?: string | undefined;
  readonly contextIds: ReadonlyArray<string>;
  readonly files?: ReadonlyArray<{ readonly id: string }> | undefined;
  readonly fileId?: string | undefined;
}): RecordingPlacement {
  const references = collectComposerContextReferences(input.prompt);
  const occurrenceIndex = references.findIndex((candidate) =>
    input.contextIds.includes(candidate.contextId),
  );
  const occurrence = occurrenceIndex === -1 ? null : references[occurrenceIndex]!;
  const previous = occurrenceIndex > 0 ? references[occurrenceIndex - 1]! : null;
  const next =
    occurrenceIndex !== -1 && occurrenceIndex + 1 < references.length
      ? references[occurrenceIndex + 1]!
      : null;
  const fileIndex =
    input.files && input.fileId !== undefined
      ? input.files.findIndex((file) => file.id === input.fileId)
      : -1;
  return {
    promptOffset: occurrence?.start ?? null,
    promptAfter:
      input.promptAfter ??
      (occurrence ? removeInlineContextReference(input.prompt, occurrence.contextId).prompt : null),
    adjacentBeforeContextId:
      occurrence && previous && /^ *$/.test(input.prompt.slice(previous.end, occurrence.start))
        ? previous.contextId
        : null,
    adjacentAfterContextId:
      occurrence && next && /^ *$/.test(input.prompt.slice(occurrence.end, next.start))
        ? next.contextId
        : null,
    fileIndex: fileIndex === -1 ? null : fileIndex,
    followingFileIds:
      input.files && fileIndex !== -1
        ? input.files.slice(fileIndex + 1).map((file) => file.id)
        : [],
  };
}

export function restoreRecordingReferenceInPrompt(
  prompt: string,
  reference: ComposerContextReference,
  placement: RecordingPlacement | undefined,
): string {
  if (collectInlineContextIds(prompt).includes(reference.contextId)) return prompt;
  if (!placement || placement.promptOffset === null) {
    return ensureInlineContextReferences(prompt, [reference]);
  }
  let offset: number;
  if (placement.promptAfter !== null && prompt === placement.promptAfter) {
    offset = Math.min(placement.promptOffset, prompt.length);
  } else {
    const references = collectComposerContextReferences(prompt);
    const after = placement.adjacentAfterContextId
      ? references.find((candidate) => candidate.contextId === placement.adjacentAfterContextId)
      : undefined;
    const before = placement.adjacentBeforeContextId
      ? references.find((candidate) => candidate.contextId === placement.adjacentBeforeContextId)
      : undefined;
    if (after) {
      offset = after.start;
    } else if (before) {
      offset = before.end;
    } else {
      offset = snapOutsideInlineTokens(prompt, Math.min(placement.promptOffset, prompt.length));
    }
  }
  return insertInlineContextReference(prompt, offset, reference).prompt;
}

export function restoreDraftFileOrder(
  target: ComposerThreadTarget,
  fileId: string,
  placement: RecordingPlacement | undefined,
): void {
  if (!placement || placement.fileIndex === null) return;
  const live = resolveLiveComposerDraftTarget(target) ?? target;
  const draftKey = composerTargetKey(live);
  if (draftKey.length === 0) return;
  useComposerDraftStore.setState((state) => {
    const draft = state.draftsByThreadKey[draftKey];
    if (!draft) return state;
    const restored = draft.files.find((file) => file.id === fileId);
    if (!restored) return state;
    const remaining = draft.files.filter((file) => file.id !== fileId);
    const following = new Set(placement.followingFileIds);
    const beforeIndex = remaining.findIndex((file) => following.has(file.id));
    const insertIndex =
      beforeIndex !== -1 ? beforeIndex : Math.min(placement.fileIndex!, remaining.length);
    const reordered = [
      ...remaining.slice(0, insertIndex),
      restored,
      ...remaining.slice(insertIndex),
    ];
    if (reordered.every((file, index) => file === draft.files[index])) return state;
    return {
      draftsByThreadKey: {
        ...state.draftsByThreadKey,
        [draftKey]: { ...draft, files: reordered },
      },
    };
  });
}

export function useRecordingUndo({
  key,
  environmentId,
  resolveKey,
  restore,
}: RecordingOwner & {
  readonly resolveKey?: (() => string | null) | undefined;
}) {
  const receive = useStableCallback(restore);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Undo outlives the editor that offered it, including navigation away and back.
  useLayoutEffect(() => {
    const editor = { key, environmentId, restore: receive };
    editors.add(editor);
    return () => {
      editors.delete(editor);
    };
  }, [key, environmentId, receive]);

  return (
    recording: Recording,
    options?: {
      readonly discard?: (() => void) | undefined;
      readonly placement?: RecordingPlacement | undefined;
    },
  ) => {
    const noticeKey = `${environmentId}\0${recording.id}`;
    const previous = activeNotices.get(noticeKey);
    if (previous) {
      previous.superseded = true;
      activeNotices.delete(noticeKey);
      if (previous.toastId !== null) toastManager.close(previous.toastId);
    }
    const entry: ActiveNotice = {
      noticeKey,
      recording,
      discard: options?.discard,
      restoring: false,
      superseded: false,
      toastId: null,
    };
    activeNotices.set(noticeKey, entry);
    syncDraftStoreSubscription();

    void getMessages().then((m) => {
      if (activeNotices.get(noticeKey) !== entry) return;
      if ("file" in recording && isDraftFileLive(recording.id)) {
        entry.superseded = true;
        activeNotices.delete(noticeKey);
        syncDraftStoreSubscription();
        return;
      }
      const recover = async () => {
        const live = resolveKey?.() ?? key;
        const editor = Array.from(editors).find(
          (item) => item.key === live && item.environmentId === environmentId,
        );
        if (!editor) throw new Error(m(msg("This draft is no longer available.")));
        await editor.restore(recording, options?.placement);
      };
      const id = toastManager.add({
        type: "info",
        title: m(msg("Recording cancelled")),
        timeout: 10_000,
        data: { hideCopyButton: true },
        onRemove: () => {
          if (activeNotices.get(noticeKey) === entry) {
            activeNotices.delete(noticeKey);
            syncDraftStoreSubscription();
          }
          if (
            !entry.restoring &&
            !entry.superseded &&
            (!("file" in recording) || !isDraftFileLive(recording.id))
          ) {
            entry.discard?.();
          }
        },
        actionProps: {
          children: m(msg("Undo")),
          onClick: () => {
            if (entry.restoring || entry.superseded) return;
            entry.restoring = true;
            void recover().then(
              () => {
                if (activeNotices.get(noticeKey) === entry) {
                  activeNotices.delete(noticeKey);
                  syncDraftStoreSubscription();
                }
                toastManager.close(id);
              },
              (error) => {
                entry.restoring = false;
                toastManager.add({
                  type: "error",
                  title:
                    thrownErrorMessage(error, m) ?? m(msg("Could not finish voice recording.")),
                });
              },
            );
          },
        },
      });
      entry.toastId = id;
    });
  };
}
