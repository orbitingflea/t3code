<<<<<<< 5a9ffde54884725570d6c14dabac25a1b308da9d
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
=======
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
>>>>>>> 6994b011d2
import { previewRuntimeTabId } from "../../browser/previewRuntimeTabId";
import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
import {
  RightPanelSplitView,
  type RightPanelSplitViewProps,
} from "../../fork/rightPanelSplit/RightPanelSplitView";
import { useThreadPreviewState } from "../../previewStateStore";
import { RightPanelSheet } from "../RightPanelSheet";
import { useRightPanelEdgeCollapse } from "../../fork/rightPanelEdgeCollapse/useRightPanelEdgeCollapse";

type ChatRightPanelProps = Omit<
  RightPanelSplitViewProps,
  | "mode"
  | "inlineSize"
  | "maximized"
  | "surfaceHidden"
  | "previewSessions"
  | "desktopByTabId"
  | "previewRuntimeTabId"
  | "widthStorageKey"
> & {
  readonly sheet: boolean;
  readonly maximized: boolean;
  readonly workspaceLayoutElement: HTMLElement | null;
  readonly widthStorageKey: string | undefined;
  readonly sheetAnimationDurationMs: number;
  readonly onCloseSheet: () => void;
  readonly onMaximizePanel: () => void;
};

/**
 * The right panel, inline beside the chat column or as a sheet on narrow
 * layouts. Resize drag width and browser preview session state live here rather
 * than in ChatView so frequent updates stay localized to the panel.
 */
export function ChatRightPanel(props: ChatRightPanelProps) {
  const {
    threadRef,
    sheet,
    workspaceLayoutElement,
    widthStorageKey,
    sheetAnimationDurationMs,
    onCloseSheet,
    onMaximizePanel,
    maximized,
    layoutControls,
    ...tabs
  } = props;
  const { inlineSize, surfaceHidden } = useRightPanelEdgeCollapse({
    inlineSize: usePreviewPanelInlineSize({ container: workspaceLayoutElement, widthStorageKey }),
    container: workspaceLayoutElement,
    widthStorageKey: scopedThreadKey(threadRef),
    enabled: !sheet && tabs.open === true && !maximized,
    onClosePanel: onCloseSheet,
    onMaximizePanel,
  });
  const previewState = useThreadPreviewState(threadRef);
  const resolvePreviewRuntimeTabId = (tabId: string) =>
    previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId);
  if (!sheet) {
    return (
      <RightPanelSplitView
        {...tabs}
        threadRef={threadRef}
        mode="inline"
        maximized={maximized}
        inlineSize={inlineSize}
        surfaceHidden={surfaceHidden}
        previewSessions={previewState.sessions}
        desktopByTabId={previewState.desktopByTabId}
        previewRuntimeTabId={resolvePreviewRuntimeTabId}
      />
    );
  }
  return (
    <RightPanelSheet
      animationDurationMs={sheetAnimationDurationMs}
      open={tabs.open === true}
      onClose={onCloseSheet}
    >
      <RightPanelSplitView
        {...tabs}
        threadRef={threadRef}
        mode="sheet"
        inlineSize={inlineSize}
        layoutControls={layoutControls}
        previewSessions={previewState.sessions}
        desktopByTabId={previewState.desktopByTabId}
        previewRuntimeTabId={resolvePreviewRuntimeTabId}
      />
    </RightPanelSheet>
  );
}
