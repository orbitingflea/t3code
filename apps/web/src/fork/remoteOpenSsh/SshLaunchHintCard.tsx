import type { EditorId } from "@t3tools/contracts/editor";
import { InfoIcon, XIcon } from "lucide-react";
import { createPortal } from "react-dom";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";

import {
  formatDesktopEditorDisplayName,
  isVsCodeFamilyEditor,
  useSshOnboardingCopy,
} from "./sshOnboardingCopy";

export const SSH_LAUNCH_HINT_TIMEOUT_MS = 30_000;

export function SshLaunchHintCard({
  editorId,
  webVscodeAvailable,
  onDismiss,
  onUseWebEditor,
  onManageKeys,
}: {
  readonly editorId: EditorId | null;
  readonly webVscodeAvailable: boolean;
  readonly onDismiss: () => void;
  readonly onUseWebEditor: () => void;
  readonly onManageKeys: () => void;
}) {
  const copy = useSshOnboardingCopy();
  if (editorId === null || typeof document === "undefined") {
    return null;
  }

  const editorName = formatDesktopEditorDisplayName(editorId);
  const steps = copy.launchHintSteps(editorName, isVsCodeFamilyEditor(editorId));

  return createPortal(
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-4 bottom-4 z-100 w-[calc(100%-2rem)] max-w-90 sm:right-8 sm:bottom-8"
      data-position="bottom-right"
      data-slot="ssh-launch-hint"
      role="status"
    >
      <div
        className="dropdown-glass pointer-events-auto relative overflow-visible rounded-lg text-popover-foreground shadow-xl shadow-black/25"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          onDismiss();
        }}
      >
        <div className="absolute -top-1.5 -right-1.5 z-20">
          <button
            aria-label={copy.dismissLaunchHint}
            className={cn(
              "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border/60 bg-popover/92 text-muted-foreground shadow-sm outline-none backdrop-blur-sm",
              "transition-[color,background-color,box-shadow] hover:bg-popover hover:text-foreground",
              "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
            )}
            data-slot="ssh-launch-hint-close"
            type="button"
            onClick={onDismiss}
          >
            <XIcon aria-hidden="true" className="size-3" strokeWidth={2.25} />
          </button>
        </div>
        <div className="flex flex-col gap-2 py-2.5 pr-3.5 pl-3.5 text-sm">
          <div className="flex min-w-0 flex-col gap-0.5 pr-5">
            <div className="flex min-w-0 items-center gap-2">
              <div className="flex h-lh w-4 shrink-0 items-center justify-center">
                <InfoIcon aria-hidden="true" className="size-4 text-info" />
              </div>
              <div className="min-w-0 wrap-break-word font-medium">
                {copy.launchHintTitle(editorName)}
              </div>
            </div>
            <ol className="mt-1 flex list-none flex-col gap-1 text-xs leading-relaxed text-muted-foreground select-text">
              {steps.map((step, index) => (
                <li key={step}>
                  {index + 1}. {step}
                </li>
              ))}
            </ol>
          </div>
          <div className="flex w-full flex-wrap items-center justify-end gap-1.5">
            {webVscodeAvailable ? (
              <>
                <Button size="xs" type="button" variant="ghost" onClick={onManageKeys}>
                  {copy.manageKeysAction}
                </Button>
                <Button size="xs" type="button" variant="outline" onClick={onUseWebEditor}>
                  {copy.useWebEditor}
                </Button>
              </>
            ) : (
              <Button size="xs" type="button" variant="outline" onClick={onManageKeys}>
                {copy.manageKeysAction}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
