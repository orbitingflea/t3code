import type { ScopedThreadRef } from "@t3tools/contracts";
import { previewRuntimeTabId } from "../../browser/previewRuntimeTabId";
import { usePreviewPanelInlineSize } from "../../hooks/usePreviewPanelInlineSize";
<<<<<<< origin/main
import {
  RightPanelSplitView,
  type RightPanelSplitViewProps,
} from "../../fork/rightPanelSplit/RightPanelSplitView";
=======
import { useThreadPreviewState } from "../../previewStateStore";
>>>>>>> upstream/main
import { RightPanelSheet } from "../RightPanelSheet";
import { useRightPanelEdgeCollapse } from "../../fork/rightPanelEdgeCollapse/useRightPanelEdgeCollapse";

type ChatRightPanelProps = Omit<
<<<<<<< origin/main
  RightPanelSplitViewProps,
  "mode" | "inlineSize" | "maximized" | "surfaceHidden"
> & {
=======
  RightPanelTabsProps,
  | "mode"
  | "inlineSize"
  | "maximized"
  | "previewSessions"
  | "desktopByTabId"
  | "previewRuntimeTabId"
  | "widthStorageKey"
> & {
  readonly threadRef: ScopedThreadRef;
>>>>>>> upstream/main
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
    widthStorageKey,
    enabled: !sheet && tabs.open === true && !maximized,
    onClosePanel: onCloseSheet,
    onMaximizePanel,
  });
  const previewState = useThreadPreviewState(threadRef);
  const resolvePreviewRuntimeTabId = (tabId: string) =>
    previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId);
  if (!sheet) {
    return (
<<<<<<< origin/main
      <RightPanelSplitView
=======
      <RightPanelTabs
>>>>>>> upstream/main
        {...tabs}
        mode="inline"
        maximized={maximized}
        inlineSize={inlineSize}
<<<<<<< origin/main
        surfaceHidden={surfaceHidden}
=======
        previewSessions={previewState.sessions}
        desktopByTabId={previewState.desktopByTabId}
        previewRuntimeTabId={resolvePreviewRuntimeTabId}
>>>>>>> upstream/main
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
