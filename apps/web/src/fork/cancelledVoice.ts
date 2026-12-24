import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ComposerFileAttachment } from "../composerDraftStore";
import { useLayoutEffect } from "react";
import { useStableCallback } from "../hooks/useStableCallback";
import { getMessages, msg } from "gt-react";
import { toastManager } from "../components/ui/toast";

export const RAW_AUDIO_ESCAPE_HINT = "Esc saves the recording to your draft";

type Recording = ComposerFileAttachment | ChatFileAttachment;

type RecordingOwner = {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly restore: (recording: Recording) => Promise<void>;
};

const editors = new Set<RecordingOwner>();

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

  return (recording: Recording, discard?: () => void) => {
    void getMessages().then((m) => {
      const recover = async () => {
        const live = resolveKey?.() ?? key;
        const editor = Array.from(editors).find(
          (item) => item.key === live && item.environmentId === environmentId,
        );
        if (!editor) throw new Error(m(msg("This draft is no longer available.")));
        await editor.restore(recording);
      };
      let restoring = false;
      const id = toastManager.add({
        type: "info",
        title: m(msg("Recording cancelled")),
        timeout: 10_000,
        data: { hideCopyButton: true },
        onRemove: () => {
          if (!restoring) discard?.();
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
    });
  };
}
