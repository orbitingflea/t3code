import type { ScopedThreadRef } from "@t3tools/contracts";
import { DASHBOARD_LINK_HREF } from "@t3tools/shared/displayModes";

import { ContextChip, ContextChipLabel } from "../../components/ContextChip";
import { hastPlainTextDeep } from "../../components/chat/markdownHast.logic";
import { toastManager } from "../../components/ui/toast";
import { requestWorkspaceFocus } from "../../lib/workspaceFocus";
import {
  rightPanelHostRef,
  selectActiveRightPanel,
  useRightPanelStore,
} from "../../rightPanelStore";
import { openedSync } from "../rightPanelSplit/linkSources";
import { type PanelLink, startPanelOnlyDrag } from "../rightPanelSplit/panelLinkDrag";
import { FORK_SURFACES, threadHasModeSurface } from "./dashboardSurface";

/** "open" for the Dashboard link, "inert" for any other `t3-dashboard:` link, null otherwise. */
export function parseDashboardHref(href: string | undefined): "open" | "inert" | null {
  if (href === DASHBOARD_LINK_HREF) return "open";
  return href?.startsWith(DASHBOARD_LINK_HREF) ? "inert" : null;
}

/** A Dashboard link's written text, or "Dashboard" when it has none of its own. */
export function dashboardLinkLabel(node: unknown, href: string): string {
  const written = hastPlainTextDeep(node).trim();
  return written === "" || written === href ? "Dashboard" : written;
}

/** Host panel thread on the same environment, or null when a hosted thread targets another host. */
function dashboardTargetRef(threadRef: ScopedThreadRef): ScopedThreadRef | null {
  const host = rightPanelHostRef(threadRef);
  return host.environmentId === threadRef.environmentId ? host : null;
}

function openDashboard(threadRef: ScopedThreadRef) {
  const target = dashboardTargetRef(threadRef);
  if (target === null) {
    toastManager.add({ type: "info", title: "Open this thread on its own to open the Dashboard" });
    return;
  }
  if (!threadHasModeSurface(target, "dashboard")) {
    toastManager.add({ type: "info", title: "Dashboard is not available in this session" });
    return;
  }
  const store = useRightPanelStore.getState();
  const alreadyShown = selectActiveRightPanel(store.byThreadKey, target) === "dashboard";
  store.open(target, "dashboard");
  // Opening an already active tab changes no panel state, so nothing else moves focus there.
  if (alreadyShown) requestWorkspaceFocus({ area: "panel" });
}

/** What a drop of the chip on a right-panel pane opens, when the click would open the Dashboard. */
function dashboardPanelLink(threadRef: ScopedThreadRef): PanelLink | null {
  const target = dashboardTargetRef(threadRef);
  if (target === null || !threadHasModeSurface(target, "dashboard")) return null;
  return {
    panelRef: target,
    open: () => openedSync(target, () => openDashboard(target)),
  };
}

/** A chat link to the Dashboard: a chip that opens it, or plain text when it cannot. */
export function DashboardLinkChip(props: {
  readonly threadRef: ScopedThreadRef | undefined;
  readonly node: unknown;
  readonly href: string;
}) {
  const label = dashboardLinkLabel(props.node, props.href);
  const { threadRef } = props;
  if (parseDashboardHref(props.href) !== "open" || threadRef === undefined) return label;
  const Icon = FORK_SURFACES.dashboard.icon;
  return (
    <ContextChip
      render={<button type="button" />}
      aria-label={label === "Dashboard" ? "Open the Dashboard" : `${label}. Open the Dashboard`}
      data-markdown-copy={`[${label.replace(/[\\[\]*_`<>&]/g, "\\$&")}](${DASHBOARD_LINK_HREF})`}
      onClick={() => openDashboard(threadRef)}
      draggable
      onDragStart={(event) => startPanelOnlyDrag(event, dashboardPanelLink(threadRef))}
    >
      <Icon aria-hidden />
      <ContextChipLabel>{label}</ContextChipLabel>
    </ContextChip>
  );
}
