import { AuthFilesystemReadScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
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
import { useTreeChatOfferedFor } from "../treeChat/treeChatCapabilityRead";
import { useBoardOfferedFor } from "../whiteboard/role";
import { ProjectLinks } from "./ProjectLinks";
import {
  findExistingTerminalSurface,
  resolveQuickOpenTargets,
  type QuickOpenTarget,
} from "./quickOpen.logic";

const SHORTCUT_PRESENTATION = {
  whiteboard: { label: FORK_SURFACES.whiteboard.label, icon: FORK_SURFACES.whiteboard.icon },
  taskboard: { label: FORK_SURFACES.taskboard.label, icon: FORK_SURFACES.taskboard.icon },
  "tree-chat": { label: FORK_SURFACES["tree-chat"].label, icon: FORK_SURFACES["tree-chat"].icon },
  terminal: { label: "Terminal", icon: TerminalSquare },
} as const satisfies Record<QuickOpenTarget, { readonly label: string; readonly icon: unknown }>;

export function ThreadDetailsQuickOpen(props: {
  readonly threadRef: ScopedThreadRef;
  readonly hasProject: boolean;
  readonly cwd: string | null;
  readonly workspaceMutationId?: string | null | undefined;
}) {
  const { threadRef, hasProject, cwd } = props;
  const whiteboardOffered = useBoardOfferedFor(threadRef);
  const treeChatOffered = useTreeChatOfferedFor(threadRef);
  const canOperateTerminal = useEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);
  const canReadFiles = useEnvironmentScope(threadRef.environmentId, AuthFilesystemReadScope);
  const hasExistingTerminal = useRightPanelStore(
    (state) =>
      findExistingTerminalSurface(
        selectThreadRightPanelState(state.byThreadKey, rightPanelHostRef(threadRef)),
      ) !== null,
  );
  const terminalActions = useThreadTerminalActions(threadRef);

  const targets = resolveQuickOpenTargets({
    whiteboardOffered,
    treeChatOffered,
    terminalAvailable: hasExistingTerminal || (hasProject && canOperateTerminal),
  });

  const openTerminal = () => {
    const store = useRightPanelStore.getState();
    const hostRef = rightPanelHostRef(threadRef);
    const existing = findExistingTerminalSurface(
      selectThreadRightPanelState(store.byThreadKey, hostRef),
    );
    if (existing !== null) {
      store.activateSurface(threadRef, existing.id);
      return existing.activeTerminalId;
    }
    const launched = terminalActions.launchTerminal({
      place: (terminalId) => store.openTerminal(threadRef, terminalId),
    });
    return launched ? launched.terminalId : null;
  };

  const handleSelect = (target: QuickOpenTarget) => {
    const store = useRightPanelStore.getState();
    const hostRef = rightPanelHostRef(threadRef);
    if (target === "terminal") {
      const terminalId = openTerminal();
      if (terminalId === null) return;
      dockFloatingPreviewInPanel(hostRef);
      focusTerminal(hostRef, terminalId);
    } else {
      store.open(threadRef, target);
      dockFloatingPreviewInPanel(hostRef);
    }
    store.setThreadPanelOpen(threadRef, "popover", false);
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-quick-open-heading"
      title="Quick open"
      showHeading={false}
    >
      <div className="flex flex-col">
        {targets.map((target) => {
          const { icon: Icon, label } = SHORTCUT_PRESENTATION[target];
          return (
            <ThreadDetailsControl
              key={target}
              size="xs"
              variant="ghost"
              onClick={() => handleSelect(target)}
            >
              <Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
              <span className={cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>{label}</span>
            </ThreadDetailsControl>
          );
        })}
        {cwd !== null && canReadFiles ? (
          <ProjectLinks
            key={`${threadRef.environmentId}:${cwd}`}
            threadRef={threadRef}
            cwd={cwd}
            workspaceMutationId={props.workspaceMutationId ?? null}
          />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
