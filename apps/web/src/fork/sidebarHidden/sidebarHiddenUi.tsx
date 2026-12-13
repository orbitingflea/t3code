import type { ReactNode } from "react";
import { EyeIcon, EyeOffIcon } from "lucide-react";

import type { SidebarDropVerb } from "../../components/Sidebar.logic";
import { SIDEBAR_HIDDEN_COPY } from "../forkCopy";

const hiddenDropVerbBadges: Partial<Record<SidebarDropVerb, ReactNode>> = {
  settle: (
    <>
      <EyeOffIcon aria-hidden className="size-3" />
      {SIDEBAR_HIDDEN_COPY.hideAction}
    </>
  ),
  unsettle: (
    <>
      <EyeIcon aria-hidden className="size-3" />
      {SIDEBAR_HIDDEN_COPY.unhideAction}
    </>
  ),
};

export function resolveSidebarDropVerbBadge(
  verb: SidebarDropVerb,
  hiddenShelfEnabled: boolean,
  fallback: ReactNode,
): ReactNode {
  if (!hiddenShelfEnabled) return fallback;
  return hiddenDropVerbBadges[verb] ?? fallback;
}

export interface SidebarHiddenRowActionOverride {
  readonly ariaLabel: string;
  readonly label: ReactNode;
  readonly content: ReactNode;
}

export function resolveSidebarHiddenRowAction(
  kind: "unhide" | "hide-icon" | "hide-labeled",
  hiddenShelfEnabled: boolean,
): SidebarHiddenRowActionOverride | null {
  if (!hiddenShelfEnabled) return null;
  if (kind === "unhide") {
    return {
      ariaLabel: SIDEBAR_HIDDEN_COPY.unhideThreadAction,
      label: SIDEBAR_HIDDEN_COPY.unhideThreadAction,
      content: <EyeIcon className="mb-px size-3.5" />,
    };
  }
  if (kind === "hide-icon") {
    return {
      ariaLabel: SIDEBAR_HIDDEN_COPY.hideThreadAction,
      label: SIDEBAR_HIDDEN_COPY.hideThreadAction,
      content: <EyeOffIcon className="size-3" />,
    };
  }
  return {
    ariaLabel: SIDEBAR_HIDDEN_COPY.hideThreadAction,
    label: SIDEBAR_HIDDEN_COPY.hideThreadAction,
    content: (
      <>
        <EyeOffIcon className="size-3.5" />
        {SIDEBAR_HIDDEN_COPY.hideAction}
      </>
    ),
  };
}

export function SidebarHiddenGroupMenuItem({ settled }: { readonly settled: boolean }) {
  return settled ? (
    <>
      <EyeIcon />
      {SIDEBAR_HIDDEN_COPY.unhideGroupAction}
    </>
  ) : (
    <>
      <EyeOffIcon />
      {SIDEBAR_HIDDEN_COPY.hideGroupAction}
    </>
  );
}

export function resolveHiddenStatusLineProps(isUnsettling: boolean): {
  readonly icon: ReactNode;
  readonly label: string;
  readonly actionLabel: string;
} {
  return {
    icon: <EyeOffIcon />,
    label: SIDEBAR_HIDDEN_COPY.hiddenStatus,
    actionLabel: isUnsettling
      ? SIDEBAR_HIDDEN_COPY.unhidingStatus
      : SIDEBAR_HIDDEN_COPY.unhideAction,
  };
}
