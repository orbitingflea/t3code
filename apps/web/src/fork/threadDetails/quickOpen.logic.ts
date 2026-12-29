import type { RightPanelSurface, ThreadRightPanelState } from "../../rightPanelStore";

export const FORK_THREAD_DETAILS_ITEMS = [
  { id: "quickOpen", label: "Quick open", defaultVisible: true },
] as const;

export const FORK_THREAD_DETAILS_BLOCKS = [
  { id: "quickOpen", group: null, label: "Quick open" },
] as const;

export const FORK_THREAD_DETAILS_BOTTOM_ITEMS = [
  { id: "quotaForecast", label: "Quota forecast", defaultVisible: true },
] as const;

export const FORK_THREAD_DETAILS_BOTTOM_BLOCKS = [
  { id: "quotaForecast", group: null, label: "Quota forecast" },
] as const;

export type QuickOpenTarget = "whiteboard" | "taskboard" | "tree-chat" | "terminal";
export type TerminalPanelSurface = Extract<RightPanelSurface, { kind: "terminal" }>;

/**
 * Picks the existing right-panel terminal tab to focus: the active tab, then the split pane's
 * other shown tab, then the first terminal tab in the strip.
 */
export function findExistingTerminalSurface(
  panelState: Pick<ThreadRightPanelState, "activeSurfaceId" | "surfaces" | "split">,
): TerminalPanelSurface | null {
  const active =
    panelState.activeSurfaceId === null
      ? undefined
      : panelState.surfaces.find((surface) => surface.id === panelState.activeSurfaceId);
  if (active?.kind === "terminal") return active;
  const otherId = panelState.split?.otherShownId;
  const other =
    otherId === undefined
      ? undefined
      : panelState.surfaces.find((surface) => surface.id === otherId);
  if (other?.kind === "terminal") return other;
  return panelState.surfaces.find((surface) => surface.kind === "terminal") ?? null;
}

export function resolveQuickOpenTargets(input: {
  readonly whiteboardOffered: boolean;
  readonly treeChatOffered: boolean;
  readonly terminalAvailable: boolean;
}): ReadonlyArray<QuickOpenTarget> {
  return [
    ...(input.whiteboardOffered ? (["whiteboard"] as const) : []),
    "taskboard",
    ...(input.treeChatOffered ? (["tree-chat"] as const) : []),
    ...(input.terminalAvailable ? (["terminal"] as const) : []),
  ];
}
