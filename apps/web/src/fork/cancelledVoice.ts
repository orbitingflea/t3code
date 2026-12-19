import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { getMessages, msg } from "gt-react";
import { toastManager } from "../components/ui/toast";

export function offerRecordingUndo(restore: () => Promise<void>, discard?: () => void) {
  void getMessages().then((m) => {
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
          void restore().then(
            () => toastManager.close(id),
            (error) => {
              restoring = false;
              toastManager.add({
                type: "error",
                title: thrownErrorMessage(error, m) ?? m(msg("Could not finish voice recording.")),
              });
            },
          );
        },
      },
    });
  });
}
