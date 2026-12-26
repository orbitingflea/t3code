import type { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type { AnytaskSummary } from "@t3tools/contracts/fork/anytaskDashboard";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { observeResize } from "~/lib/observeResize";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { computeRowEndIndex, taskIdentityKey, type AnytaskSectionGroup } from "./anytaskState";
import { isTaskUnread, type TaskboardSeenState } from "./taskboardUnread";
import { TaskDetailTray, taskOverview } from "./TaskDetailTray";

/** Matches the tray's close transition so the closed tray leaves the DOM once it has collapsed. */
const TRAY_CLOSE_MS = 160;

function TaskHoverPreview(props: { readonly task: AnytaskSummary }) {
  const { task } = props;
  const m = useMessages();
  const age = formatRelativeTimeLabel(task.updatedAt, m);
  const showAsk = task.state === "blocked" && Boolean(task.ask);
  const overview = taskOverview(task);

  return (
    <div className="flex flex-col gap-1">
      <div className="font-medium text-foreground [overflow-wrap:anywhere]">{task.title}</div>
      {overview ? (
        <div className="line-clamp-3 text-foreground/90 [overflow-wrap:anywhere]">{overview}</div>
      ) : null}
      {showAsk ? (
        <div className="border-warning border-l-2 pl-1.5 text-foreground [overflow-wrap:anywhere]">
          {task.ask}
        </div>
      ) : null}
      {task.status ? (
        <div className="text-muted-foreground [overflow-wrap:anywhere]">{task.status}</div>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
        <span className="font-mono">{task.id}</span>
        {task.projects.map((project) => (
          <span key={project}>{project}</span>
        ))}
        {age ? <span>{age}</span> : null}
      </div>
    </div>
  );
}

function pillClassName(selected: boolean, done: boolean) {
  return cn(
    "relative inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-full border px-2.5 py-0.75 text-left text-xs leading-snug transition-[background-color,border-color,box-shadow] duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset motion-reduce:transition-none",
    selected
      ? "border-foreground/40 bg-accent font-medium text-foreground"
      : "border-border bg-muted/40 hover:border-foreground/20 hover:bg-accent",
    !selected && (done ? "text-muted-foreground" : "text-foreground"),
  );
}

function TaskPill(props: {
  readonly task: AnytaskSummary;
  readonly selected: boolean;
  readonly unread: boolean;
  readonly onToggle: () => void;
}) {
  const { task, selected, unread, onToggle } = props;
  const tooltipActionsRef = useRef<TooltipPrimitive.Root.Actions | null>(null);

  const pill = (
    <button
      type="button"
      data-slot="anytask-row"
      data-task-id={task.id}
      data-unread={unread ? "true" : undefined}
      aria-expanded={selected}
      onClick={onToggle}
      onContextMenu={() => tooltipActionsRef.current?.close()}
      className={pillClassName(selected, task.state === "done")}
    >
      <span
        className={cn(
          "min-w-0",
          selected ? "whitespace-normal [overflow-wrap:anywhere]" : "truncate",
        )}
      >
        {task.title}
      </span>
      {unread ? (
        <>
          <span
            aria-hidden="true"
            data-slot="anytask-unread"
            className="pointer-events-none absolute -top-0.5 right-px size-[7px] rounded-full bg-success ring-2 ring-(--tb-card)"
          />
          <span className="sr-only">unread</span>
        </>
      ) : null}
    </button>
  );

  return (
    <Tooltip disabled={selected} actionsRef={tooltipActionsRef}>
      <TooltipTrigger render={pill} />
      {selected ? null : (
        <TooltipPopup side="left" align="start" sideOffset={8}>
          <TaskHoverPreview task={task} />
        </TooltipPopup>
      )}
    </Tooltip>
  );
}

/**
 * The index of the last pill on the tray task's wrapped row, measured before paint and kept in
 * step with pill and container resizes. Falls back to the tray task itself until measured.
 */
function useTrayRowEnd(
  wall: HTMLElement | null,
  trayIndex: number,
  items: ReadonlyArray<AnytaskSummary>,
): number {
  const [measured, setMeasured] = useState(-1);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures wrapped pill rows to place the tray under its row
  useLayoutEffect(() => {
    if (wall === null || trayIndex < 0) return;
    const pills = items.flatMap((task) => {
      const pill = wall.querySelector<HTMLElement>(
        `[data-slot="anytask-row"][data-task-id="${CSS.escape(task.id)}"]`,
      );
      return pill === null ? [] : [pill];
    });
    const measure = () => {
      const style = getComputedStyle(wall);
      const contentWidth =
        wall.getBoundingClientRect().width -
        (Number.parseFloat(style.paddingLeft) || 0) -
        (Number.parseFloat(style.paddingRight) || 0);
      setMeasured(
        computeRowEndIndex(
          pills.map((pill) => pill.getBoundingClientRect().width),
          Number.parseFloat(style.columnGap) || 0,
          contentWidth,
          trayIndex,
        ),
      );
    };
    measure();
    return observeResize([wall, ...pills], measure);
  }, [wall, trayIndex, items]);
  return measured >= trayIndex ? measured : trayIndex;
}

export function TaskSectionCard(props: {
  readonly group: AnytaskSectionGroup;
  readonly open: boolean;
  readonly visible: boolean;
  readonly expandedTaskKey: string | null;
  readonly animateOpenTaskKey: string | null;
  readonly seen: TaskboardSeenState;
  readonly threadRef: ScopedThreadRef;
  readonly onToggleSection: () => void;
  readonly onToggleTask: (task: AnytaskSummary) => void;
  readonly onCloseTask: () => void;
}) {
  const {
    group,
    open,
    visible,
    expandedTaskKey,
    animateOpenTaskKey,
    seen,
    threadRef,
    onToggleSection,
    onToggleTask,
    onCloseTask,
  } = props;
  const m = useMessages();
  const [wall, setWall] = useState<HTMLDivElement | null>(null);

  // The tray keeps its task while it plays the close transition after the task is deselected.
  const selectedTaskKey =
    expandedTaskKey !== null &&
    group.items.some((task) => taskIdentityKey(task) === expandedTaskKey)
      ? expandedTaskKey
      : null;
  const [trayTaskKey, setTrayTaskKey] = useState(selectedTaskKey);
  if (selectedTaskKey !== null && selectedTaskKey !== trayTaskKey) {
    setTrayTaskKey(selectedTaskKey);
  }
  const trayOpen = trayTaskKey !== null && trayTaskKey === selectedTaskKey;
  const trayClosing = trayTaskKey !== null && !trayOpen;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the closed tray after its close transition
  useEffect(() => {
    if (!trayClosing) return;
    const handle = setTimeout(() => setTrayTaskKey(null), TRAY_CLOSE_MS);
    return () => clearTimeout(handle);
  }, [trayClosing]);

  const trayIndex =
    trayTaskKey === null
      ? -1
      : group.items.findIndex((task) => taskIdentityKey(task) === trayTaskKey);
  const trayTask = trayIndex < 0 ? undefined : group.items[trayIndex];
  const rowEnd = useTrayRowEnd(wall, trayIndex, group.items);

  if (group.items.length === 0) return null;

  const blocked = group.state === "blocked";
  const countLabel =
    group.state === "done" && group.totalCount > group.items.length
      ? `${group.items.length} / ${group.totalCount}`
      : String(group.totalCount);
  const latestAge = formatRelativeTimeLabel(group.items[0]!.updatedAt, m);
  const hasUnread = group.items.some((task) => isTaskUnread(seen, task));

  const wallChildren: Array<ReactNode> = [];
  const trayInsertIndex = Math.min(group.items.length - 1, Math.max(0, rowEnd));
  for (let index = 0; index < group.items.length; index += 1) {
    const task = group.items[index]!;
    const taskKey = taskIdentityKey(task);
    wallChildren.push(
      <TaskPill
        key={taskKey}
        task={task}
        selected={taskKey === selectedTaskKey}
        unread={isTaskUnread(seen, task)}
        onToggle={() => onToggleTask(task)}
      />,
    );
    if (trayTask !== undefined && index === trayInsertIndex) {
      const trayKey = taskIdentityKey(trayTask);
      wallChildren.push(
        <TaskDetailTray
          key={`tray:${trayKey}`}
          task={trayTask}
          open={trayOpen}
          animateOpen={animateOpenTaskKey === trayKey}
          visible={visible && open}
          blocked={blocked}
          threadRef={threadRef}
          onClose={onCloseTask}
        />,
      );
    }
  }

  return (
    <section
      aria-label={group.label}
      className={cn(
        "rounded-lg border bg-(--tb-card) px-2.5 py-2",
        blocked
          ? "border-warning/30 [--tb-card:color-mix(in_srgb,var(--warning)_5%,var(--card))]"
          : "border-border [--tb-card:var(--card)]",
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggleSection}
        className="relative flex w-full cursor-pointer items-center gap-1.5 rounded-sm text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-3 shrink-0 text-muted-foreground transition-transform duration-150 ease-drawer motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        <span
          className={cn("font-medium", blocked ? "text-warning-foreground" : "text-foreground")}
        >
          {group.label}
        </span>
        <span className="font-mono text-2xs text-muted-foreground">{countLabel}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
          {latestAge}
          {!open && hasUnread ? (
            <>
              <span
                aria-hidden="true"
                data-slot="anytask-section-unread"
                className="size-1.5 rounded-full bg-success"
              />
              <span className="sr-only">has unread tasks</span>
            </>
          ) : null}
        </span>
      </button>
      <div
        data-slot="anytask-section-body"
        data-state={open ? "open" : "closed"}
        inert={!open}
        className={cn(
          "grid transition-[grid-template-rows,opacity,visibility] duration-150 ease-drawer motion-reduce:transition-none",
          open ? "grid-rows-[1fr] opacity-100" : "invisible grid-rows-[0fr] opacity-0",
        )}
      >
        {/* The inset keeps unread pips and focus rings clear of the clipping edge. */}
        <div className="-mx-1 min-h-0 overflow-hidden px-1">
          <div ref={setWall} className="flex flex-wrap items-start gap-1.5 pt-1.5 pb-0.5">
            {wallChildren}
          </div>
        </div>
      </div>
    </section>
  );
}
