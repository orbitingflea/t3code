import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type {
  AnytaskSnapshot,
  AnytaskState,
  AnytaskSummary,
} from "@t3tools/contracts/fork/anytaskDashboard";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { CheckCheckIcon, ListTodoIcon, RefreshCwIcon } from "lucide-react";
import { use, useEffect, useEffectEvent, useState, type KeyboardEvent } from "react";

import { AssistantSelectionToolbar } from "../../components/chat/AssistantSelectionToolbar";
import { HiddenThreadContext } from "../../components/chat/backgroundThread";
import { Button } from "../../components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../components/ui/empty";
import { Spinner } from "../../components/ui/spinner";
import { TooltipProvider, TooltipScrollDismissArea } from "../../components/ui/tooltip";
import { useRightPanelStore } from "../../rightPanelStore";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import {
  type CiteAssistantText,
  releaseTaskboardCitationViewport,
} from "../dashboard/dashboardCitation";
import {
  anytaskBoardAtom,
  EMPTY_ANYTASK_INPUT,
  groupAnytaskSections,
  SECTION_DEFAULT_OPEN,
  taskIdentityKey,
  useTaskboardUiStore,
} from "./anytaskState";
import {
  isTaskUnread,
  markTasksSeen,
  reconcileSeenState,
  useTaskboardSeenState,
} from "./taskboardUnread";
import { TaskSectionCard } from "./TaskSectionCard";

const EMPTY_SECTION_MAP: Readonly<Partial<Record<AnytaskState, boolean>>> = {};
/** Long enough for the tray's open transition; afterwards a remount (poll, tab switch) is static. */
const OPEN_ANIMATION_MS = 200;

export function TaskboardPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible?: boolean;
  readonly onCiteAssistantText?: CiteAssistantText;
}) {
  const { threadRef, visible = true, onCiteAssistantText } = props;
  const threadHidden = use(HiddenThreadContext);
  const panelVisible = visible && !threadHidden;
  const rightPanelMaximized = useRightPanelStore(
    (state) => state.byThreadKey[scopedThreadKey(threadRef)]?.maximized === true,
  );
  const canReadFilesystem = useEnvironmentScope(threadRef.environmentId, AuthFilesystemReadScope);
  const filesystemReadDenied = useEnvironmentScopeDenied(
    threadRef.environmentId,
    AuthFilesystemReadScope,
  );
  const [viewportState, setViewportState] = useState<{
    readonly element: HTMLDivElement | null;
    readonly inDialog: boolean;
  }>({ element: null, inDialog: false });
  const attachViewport = (element: HTMLDivElement) => {
    setViewportState({ element, inDialog: element.closest('[role="dialog"]') !== null });
    return () => {
      setViewportState({ element: null, inDialog: false });
      releaseTaskboardCitationViewport(element);
    };
  };
  const canCite =
    onCiteAssistantText !== undefined &&
    panelVisible &&
    !viewportState.inDialog &&
    !rightPanelMaximized;
  const boardQuery = useEnvironmentQuery(
    canReadFilesystem && panelVisible
      ? anytaskBoardAtom({
          environmentId: threadRef.environmentId,
          input: EMPTY_ANYTASK_INPUT,
        })
      : null,
  );
  const environmentId = threadRef.environmentId;
  const expandedTaskKey = useTaskboardUiStore(
    (state) => state.expandedTaskKeyByEnv[environmentId] ?? null,
  );
  const sectionOverrides = useTaskboardUiStore(
    (state) => state.sectionOpenByEnv[environmentId] ?? EMPTY_SECTION_MAP,
  );
  const toggleTaskExpandedForEnv = useTaskboardUiStore((state) => state.toggleTaskExpanded);
  const collapseTaskForEnv = useTaskboardUiStore((state) => state.collapseTask);
  const toggleSectionOpenForEnv = useTaskboardUiStore((state) => state.toggleSectionOpen);
  const [seen, setSeen] = useTaskboardSeenState(environmentId);
  const [animateOpenTaskKey, setAnimateOpenTaskKey] = useState<string | null>(null);
  const [lastReadyByEnv, setLastReadyByEnv] = useState<Readonly<Record<string, AnytaskSnapshot>>>(
    {},
  );

  const rawSnapshot = boardQuery.data;
  const retainedReady = lastReadyByEnv[environmentId] ?? null;
  if (rawSnapshot?.status === "ready" && retainedReady !== rawSnapshot) {
    setLastReadyByEnv({ ...lastReadyByEnv, [environmentId]: rawSnapshot });
  } else if (rawSnapshot?.status === "unavailable" && retainedReady !== null) {
    setLastReadyByEnv(
      Object.fromEntries(Object.entries(lastReadyByEnv).filter(([key]) => key !== environmentId)),
    );
  }
  const snapshot =
    rawSnapshot?.status === "ready" || rawSnapshot?.status === "unavailable"
      ? rawSnapshot
      : (retainedReady ?? rawSnapshot);
  const tasks = snapshot?.tasks ?? [];
  const sections = groupAnytaskSections(tasks, snapshot?.totalDoneCount ?? null);
  const isSectionOpen = (state: AnytaskState) =>
    sectionOverrides[state] ?? SECTION_DEFAULT_OPEN[state];
  const openTask =
    panelVisible && expandedTaskKey !== null
      ? (sections
          .filter((group) => isSectionOpen(group.state))
          .flatMap((group) => group.items)
          .find((task) => taskIdentityKey(task) === expandedTaskKey) ?? null)
      : null;
  const openTaskOnScreen = openTask !== null;
  const seenOpenTaskId = openTask?.id ?? null;

  const syncSeenForSnapshot = useEffectEvent(
    (
      _envId: ScopedThreadRef["environmentId"],
      readyTasks: ReadonlyArray<AnytaskSummary>,
      openTaskId: string | null,
    ) => {
      if (reconcileSeenState(seen, readyTasks, openTaskId) !== seen) {
        setSeen((current) => reconcileSeenState(current, readyTasks, openTaskId));
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles seen state in localStorage only when this tab's snapshot or open task changes, never on another tab's storage event
  useEffect(() => {
    if (rawSnapshot?.status !== "ready") return;
    syncSeenForSnapshot(environmentId, rawSnapshot.tasks, seenOpenTaskId);
  }, [environmentId, rawSnapshot, seenOpenTaskId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the one-shot open animation so later tray remounts stay static
  useEffect(() => {
    if (animateOpenTaskKey === null) return;
    const handle = setTimeout(() => setAnimateOpenTaskKey(null), OPEN_ANIMATION_MS);
    return () => clearTimeout(handle);
  }, [animateOpenTaskKey]);

  const handleRefresh = () => {
    if (!canReadFilesystem || !panelVisible || boardQuery.isPending) return;
    boardQuery.refresh();
  };

  const toggleTask = (task: AnytaskSummary) => {
    const key = taskIdentityKey(task);
    const opening = expandedTaskKey !== key;
    toggleTaskExpandedForEnv(environmentId, key);
    if (!opening) return;
    setAnimateOpenTaskKey(key);
    if (seen.seenUpdatedAt[task.id] !== task.updatedAt) {
      setSeen((current) => markTasksSeen(current, [task]));
    }
  };

  const closeTask = () => {
    const viewport = viewportState.element;
    const focused = document.activeElement;
    // Focus inside the tray would be lost when it turns inert, so hand it back to the pill.
    if (openTask !== null && focused?.closest('[data-slot="anytask-detail"]')) {
      viewport
        ?.querySelector<HTMLElement>(
          `[data-slot="anytask-row"][data-task-id="${CSS.escape(openTask.id)}"]`,
        )
        ?.focus();
    }
    collapseTaskForEnv(environmentId);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || !openTaskOnScreen) return;
    closeTask();
    event.stopPropagation();
  };

  if (filesystemReadDenied) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ListTodoIcon />
            </EmptyMedia>
            <EmptyTitle>Tasks unavailable</EmptyTitle>
            <EmptyDescription>
              Viewing host tasks requires the filesystem:read permission on this environment.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const visibleTaskCount = sections.reduce((sum, group) => sum + group.items.length, 0);
  const hasUnread = tasks.some((task) => isTaskUnread(seen, task));
  const bannerErrorMessage =
    boardQuery.error !== null && snapshot !== null
      ? boardQuery.error
      : rawSnapshot?.status === "error" && retainedReady !== null
        ? (rawSnapshot.message ?? "Failed to refresh tasks.")
        : null;
  const readyNotice =
    snapshot?.status === "ready" && snapshot.message !== null && visibleTaskCount > 0
      ? snapshot.message
      : null;

  return (
    <TooltipProvider delay={250}>
      <div className="flex h-full min-h-0 flex-col bg-background" onKeyDown={handleKeyDown}>
        <div className="flex shrink-0 items-center justify-end gap-0.5 border-border/60 border-b px-3 py-1.5">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Mark all read"
            disabled={!hasUnread}
            onClick={() => setSeen((current) => markTasksSeen(current, tasks))}
          >
            <CheckCheckIcon className="size-3.5" />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Refresh tasks"
            disabled={!canReadFilesystem || boardQuery.isPending}
            onClick={handleRefresh}
          >
            <RefreshCwIcon className="size-3.5" />
          </Button>
        </div>

        {bannerErrorMessage !== null ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-destructive/20 border-b bg-destructive/10 px-3 py-1.5 text-xs">
            <span className="min-w-0 truncate text-destructive-foreground">
              {bannerErrorMessage}
            </span>
            <Button
              size="xs"
              variant="outline"
              disabled={!canReadFilesystem || boardQuery.isPending}
              onClick={handleRefresh}
            >
              Retry
            </Button>
          </div>
        ) : null}

        {readyNotice !== null ? (
          <div className="shrink-0 border-border/50 border-b bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground">
            {readyNotice}
          </div>
        ) : null}

        <TooltipScrollDismissArea
          ref={attachViewport}
          data-assistant-citation-viewport="true"
          className="min-h-0 flex-1 overflow-y-auto"
        >
          {snapshot === null && (!canReadFilesystem || boardQuery.isPending) ? (
            <div className="flex h-full items-center justify-center">
              <Spinner />
            </div>
          ) : boardQuery.error !== null && snapshot === null ? (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyTitle>Could not load tasks</EmptyTitle>
                <EmptyDescription>{boardQuery.error}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={boardQuery.isPending}
                  onClick={handleRefresh}
                >
                  Retry
                </Button>
              </EmptyContent>
            </Empty>
          ) : snapshot?.status === "unavailable" ? (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ListTodoIcon />
                </EmptyMedia>
                <EmptyTitle>anytask is not available</EmptyTitle>
                <EmptyDescription>
                  {snapshot.message ??
                    "Install anytask and ensure it is on PATH to view tasks on this host."}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={boardQuery.isPending}
                  onClick={handleRefresh}
                >
                  Check again
                </Button>
              </EmptyContent>
            </Empty>
          ) : snapshot?.status === "error" && tasks.length === 0 ? (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyTitle>Could not read tasks</EmptyTitle>
                <EmptyDescription>
                  {snapshot.message ?? "anytask returned an error."}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={boardQuery.isPending}
                  onClick={handleRefresh}
                >
                  Retry
                </Button>
              </EmptyContent>
            </Empty>
          ) : visibleTaskCount === 0 ? (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ListTodoIcon />
                </EmptyMedia>
                <EmptyTitle>
                  {snapshot?.message !== null && snapshot?.message !== undefined
                    ? "No active tasks"
                    : "No tasks yet"}
                </EmptyTitle>
                <EmptyDescription>
                  {snapshot?.message ?? "Tasks created with anytask appear here automatically."}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="flex flex-col gap-2.5 px-3 py-2.5">
              {sections.map((group) => (
                <TaskSectionCard
                  key={`${environmentId}:${group.state}`}
                  group={group}
                  open={isSectionOpen(group.state)}
                  visible={panelVisible}
                  expandedTaskKey={expandedTaskKey}
                  animateOpenTaskKey={animateOpenTaskKey}
                  seen={seen}
                  threadRef={threadRef}
                  onToggleSection={() => toggleSectionOpenForEnv(environmentId, group.state)}
                  onToggleTask={toggleTask}
                  onCloseTask={closeTask}
                />
              ))}
            </div>
          )}
        </TooltipScrollDismissArea>

        {canCite ? (
          <AssistantSelectionToolbar
            key={`${threadRef.environmentId}:${threadRef.threadId}`}
            viewport={viewportState.element}
            isWorking={false}
            threadRef={threadRef}
            onCite={onCiteAssistantText}
          />
        ) : null}
      </div>
    </TooltipProvider>
  );
}
