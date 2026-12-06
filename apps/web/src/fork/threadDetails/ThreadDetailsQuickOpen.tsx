import { AuthTerminalOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { TerminalSquare } from "lucide-react";

import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../../components/chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../../components/chat/threadDetailsPanelStyles";
import { dockFloatingPreviewInPanel } from "../../components/preview/agentOpenedPreviews";
import { useThreadTerminalActions } from "../../components/terminal/useThreadTerminalActions";
import { focusTerminal } from "../../lib/terminalFocus";
import { cn } from "../../lib/utils";
import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import { useEnvironmentScope } from "../../state/session";
import { FORK_SURFACES } from "../dashboard/dashboardSurface";
import { useBoardOfferedFor } from "../whiteboard/role";
import {
  findExistingTerminalSurface,
  resolveQuickOpenTargets,
  type QuickOpenTarget,
} from "./quickOpen.logic";

const SHORTCUT_PRESENTATION = {
  whiteboard: { label: FORK_SURFACES.whiteboard.label, icon: FORK_SURFACES.whiteboard.icon },
  taskboard: { label: FORK_SURFACES.taskboard.label, icon: FORK_SURFACES.taskboard.icon },
  terminal: { label: "Terminal", icon: TerminalSquare },
} as const satisfies Record<QuickOpenTarget, { readonly label: string; readonly icon: unknown }>;

export function ThreadDetailsQuickOpen(props: {
  readonly threadRef: ScopedThreadRef;
  readonly hasProject: boolean;
}) {
  const { threadRef, hasProject } = props;
  const whiteboardOffered = useBoardOfferedFor(threadRef);
  const canOperateTerminal = useEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);
  const hasExistingTerminal = useRightPanelStore(
    (state) =>
      findExistingTerminalSurface(
        selectThreadRightPanelState(state.byThreadKey, rightPanelHostRef(threadRef)),
      ) !== null,
  );
  const terminalActions = useThreadTerminalActions(threadRef);

  const targets = resolveQuickOpenTargets({
    whiteboardOffered,
    terminalAvailable: hasExistingTerminal || (hasProject && canOperateTerminal),
  });

  if (targets.length === 0) return null;

  const openOrFocusSingleton = (kind: "whiteboard" | "taskboard") => {
    const store = useRightPanelStore.getState();
    store.open(threadRef, kind);
    dockFloatingPreviewInPanel(rightPanelHostRef(threadRef));
    store.setThreadPanelOpen(threadRef, "popover", false);
  };

  const openOrFocusTerminal = () => {
    const store = useRightPanelStore.getState();
    const hostRef = rightPanelHostRef(threadRef);
    const existing = findExistingTerminalSurface(
      selectThreadRightPanelState(store.byThreadKey, hostRef),
    );
    if (existing !== null) {
      store.activateSurface(threadRef, existing.id);
      dockFloatingPreviewInPanel(hostRef);
      focusTerminal(hostRef, existing.activeTerminalId);
      store.setThreadPanelOpen(threadRef, "popover", false);
      return;
    }
    const launched = terminalActions.launchTerminal({
      place: (terminalId) => store.openTerminal(threadRef, terminalId),
    });
    if (!launched) return;
    dockFloatingPreviewInPanel(hostRef);
    focusTerminal(hostRef, launched.terminalId);
    store.setThreadPanelOpen(threadRef, "popover", false);
    void launched.result;
  };

  const handleSelect = (target: QuickOpenTarget) => {
    if (target === "terminal") {
      openOrFocusTerminal();
      return;
    }
    openOrFocusSingleton(target);
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-quick-open-heading"
      title="Quick open"
      showHeading={false}
    >
      <div className="flex flex-col">
        {targets.map((target) => {
          const item = SHORTCUT_PRESENTATION[target];
          const Icon = item.icon;
          return (
            <ThreadDetailsControl
              key={target}
              size="xs"
              variant="ghost"
              part="row"
              panel
              onClick={() => handleSelect(target)}
            >
              <Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
              <span className={cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>{item.label}</span>
            </ThreadDetailsControl>
          );
        })}
      </div>
    </ThreadDetailsSection>
  );
}
