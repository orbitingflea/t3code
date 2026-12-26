import type { PreviewStreamControl } from "@t3tools/client-runtime/preview/server-browser-stream";

type Dialog = PreviewStreamControl["dialog"];

export function samePreviewDialog(previous: Dialog, next: Dialog): boolean {
  return (
    previous === next ||
    (previous !== null &&
      next !== null &&
      next.type === previous.type &&
      next.dialogId === previous.dialogId &&
      next.authChallengeId === previous.authChallengeId &&
      next.message === previous.message &&
      next.defaultValue === previous.defaultValue)
  );
}

export function previewPromptText(previous: Dialog, next: Dialog, draft: string) {
  return samePreviewDialog(previous, next) ? draft : (next?.defaultValue ?? "");
}
