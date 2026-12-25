import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  restoreInlineContextReference,
  restoreListItem,
} from "@t3tools/client-runtime/fork/removed-recording";
import {
  type ComposerFileAttachment,
  type ComposerThreadTarget,
  resolveComposerDraftKey,
  useComposerDraftStore,
} from "../composerDraftStore";
import { fileContextReference } from "../lib/composerContextRecords";
import { useLayoutEffect } from "react";
import { useStableCallback } from "../hooks/useStableCallback";
import { getMessages, msg } from "gt-react";
import { toastManager } from "../components/ui/toast";

export const RAW_AUDIO_ESCAPE_HINT = "Esc saves the recording to your draft";

type Recording = ComposerFileAttachment | ChatFileAttachment;

type RecordingDraft = {
  readonly prompt: string;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
};

type RecordingOwner = {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  /** `before` is the draft as it was when the recording was removed. */
  readonly restore: (recording: Recording, before: RecordingDraft) => Promise<void>;
};

const editors = new Set<RecordingOwner>();

const isDrafted = (id: string) =>
  Object.values(useComposerDraftStore.getState().draftsByThreadKey).some((draft) =>
    draft?.files.some((file) => file.id === id),
  );

/** Returns false when the draft has no room for the recording. */
export function restoreDraftRecording(
  target: ComposerThreadTarget,
  file: ComposerFileAttachment,
  before: RecordingDraft,
): boolean {
  const { committedIds } = useComposerDraftStore
    .getState()
    .addFiles(target, [file], { allowDuplicates: true });
  if (!committedIds.includes(file.id)) return false;
  const { contextId } = fileContextReference(file);
  useComposerDraftStore.setState((state) => {
    const key = resolveComposerDraftKey(state, target);
    const draft = key === null ? undefined : state.draftsByThreadKey[key];
    if (key === null || !draft) return state;
    return {
      draftsByThreadKey: {
        ...state.draftsByThreadKey,
        [key]: {
          ...draft,
          prompt: restoreInlineContextReference(draft.prompt, before.prompt, contextId),
          files: restoreListItem(draft.files, before.files, file),
        },
      },
    };
  });
  return true;
}

export function useRecordingUndo({
  key,
  environmentId,
  draft,
  resolveKey,
  restore,
}: RecordingOwner & {
  readonly draft: RecordingDraft;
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

  return (recording: Recording, discard?: () => void) => {
    void getMessages().then((m) => {
      const recover = async () => {
        const live = resolveKey?.() ?? key;
        const editor = Array.from(editors).find(
          (item) => item.key === live && item.environmentId === environmentId,
        );
        if (!editor) throw new Error(m(msg("This draft is no longer available.")));
        await editor.restore(recording, draft);
      };
      let release = discard;
      let restoring = false;
      const id = toastManager.add({
        type: "info",
        title: m(msg("Recording cancelled")),
        timeout: 10_000,
        data: { hideCopyButton: true },
        onRemove: () => {
          unsubscribe();
          release?.();
        },
        actionProps: {
          children: m(msg("Undo")),
          onClick: () => {
            if (restoring) return;
            restoring = true;
            void recover().then(
              () => toastManager.close(id),
              (error) => {
                restoring = false;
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
      // Undo and Ctrl+Z both hand the upload back to a draft, which may send it before the notice is gone.
      const unsubscribe = useComposerDraftStore.subscribe(() => {
        if (!isDrafted(recording.id)) return;
        release = undefined;
        toastManager.close(id);
      });
    });
  };
}
