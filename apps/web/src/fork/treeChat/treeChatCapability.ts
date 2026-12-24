import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect } from "react";

import { useClosedViewStore } from "../../closedViewStore";
import { type RightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { reconcileSplit } from "../rightPanelSplit/splitLayout.logic";
import { type TreeChatPanelStatus, useTreeChatPanelStatus } from "./treeChatCapabilityRead";

export { type TreeChatPanelStatus, useTreeChatPanelStatus } from "./treeChatCapabilityRead";

export function filterDisabledTreeChatSurfaces(
  surfaces: readonly RightPanelSurface[],
  status: TreeChatPanelStatus,
): readonly RightPanelSurface[] {
  if (status !== "off") return surfaces;
  if (!surfaces.some((surface) => surface.kind === "tree-chat")) return surfaces;
  return surfaces.filter((surface) => surface.kind !== "tree-chat");
}

/**
 * Purges persisted `tree-chat` surfaces and closed views for an environment where the feature is
 * disabled, repairing active tab and split state without firing closed-view history entries.
 */
export function sanitizeDisabledTreeChatState(environmentId: EnvironmentId): void {
  const panelState = useRightPanelStore.getState();
  let panelChanged = false;
  const nextByThreadKey = { ...panelState.byThreadKey };

  for (const [threadKey, threadState] of Object.entries(panelState.byThreadKey)) {
    const parsed = parseScopedThreadKey(threadKey);
    if (!parsed || parsed.environmentId !== environmentId) continue;
    if (!threadState.surfaces.some((surface) => surface.kind === "tree-chat")) continue;

    panelChanged = true;
    const surfaces = threadState.surfaces.filter((surface) => surface.kind !== "tree-chat");
    const activeSurfaceId =
      threadState.activeSurfaceId !== null &&
      surfaces.some((surface) => surface.id === threadState.activeSurfaceId)
        ? threadState.activeSurfaceId
        : (surfaces[0]?.id ?? null);
    const isOpen = threadState.isOpen && surfaces.length > 0;
    nextByThreadKey[threadKey] = reconcileSplit(
      threadState,
      {
        ...threadState,
        isOpen,
        surfaces,
        activeSurfaceId,
      },
      "automatic",
    );
  }

  if (panelChanged) {
    useRightPanelStore.setState({ byThreadKey: nextByThreadKey });
  }

  const closedState = useClosedViewStore.getState();
  const filteredClosed = closedState.entries.filter(
    (entry) =>
      !(
        entry.kind === "panel-tab" &&
        entry.threadRef.environmentId === environmentId &&
        entry.surface.kind === "tree-chat"
      ),
  );
  if (filteredClosed.length !== closedState.entries.length) {
    useClosedViewStore.setState({ entries: filteredClosed });
  }
}

export function useSanitizeDisabledTreeChat(
  environmentId: EnvironmentId | null,
): TreeChatPanelStatus {
  const status = useTreeChatPanelStatus(environmentId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes persisted Zustand right-panel and closed-view entries once the server reports the optional feature disabled
  useEffect(() => {
    if (environmentId !== null && status === "off") {
      sanitizeDisabledTreeChatState(environmentId);
    }
  }, [environmentId, status]);
  return status;
}
