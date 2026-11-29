import { useAtomValue } from "@effect/atom-react";
import {
  AuthFilesystemReadScope,
  DASHBOARD_DONE_LIMIT,
  DASHBOARD_TASK_STATE_TITLES,
  DASHBOARD_TASK_STATES,
  type DashboardTask,
  type DashboardTaskState,
  type ScopedThreadRef,
  type TaskDashboardSnapshot,
} from "@t3tools/contracts";
import { ChevronDown, ChevronRight } from "lucide-react";
import { type ClipboardEvent as ReactClipboardEvent, type SyntheticEvent, useState } from "react";

import { AssistantSelectionToolbar } from "../../components/chat/AssistantSelectionToolbar";
import { RelativeTime } from "../../components/RelativeTime";
import {
  Tooltip,
  TooltipPopup,
  TooltipProvider,
  TooltipScrollDismissArea,
  TooltipTrigger,
} from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { chatMarkdownClipboardPayload } from "../../markdown-clipboard";
import { useEnvironmentQuery } from "../../state/query";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import {
  type CiteAssistantText,
  dashboardCitationSourceProps,
  releaseDashboardCitationViewport,
} from "./dashboardCitation";
import { DashboardLinkScope, DashboardMarkdown } from "./dashboardMarkdown";
import { taskDashboard } from "./taskDashboardState";

const STATE_DOT_CLASS: Readonly<Record<DashboardTaskState, string>> = {
  blocked: "bg-warning",
  in_progress: "bg-info",
  todo: "bg-muted-foreground/50",
  done: "bg-success",
};

/** Distinct project labels across all tasks, sorted alphabetically. */
function projectLabels(tasks: ReadonlyArray<DashboardTask>): string[] {
  const labels = new Set<string>();
  for (const task of tasks) {
    for (const project of task.projects) {
      labels.add(project);
    }
  }
  return [...labels].toSorted((left, right) => left.localeCompare(right));
}

function groupVisibleTasks(
  tasks: ReadonlyArray<DashboardTask>,
  projectFilter: string | null,
): {
  readonly byState: Readonly<Record<DashboardTaskState, ReadonlyArray<DashboardTask>>>;
  readonly totalDone: number;
} {
  const blocked: DashboardTask[] = [];
  const in_progress: DashboardTask[] = [];
  const todo: DashboardTask[] = [];
  const done: DashboardTask[] = [];

  for (const task of tasks) {
    if (projectFilter !== null && !task.projects.includes(projectFilter)) continue;
    switch (task.state) {
      case "blocked":
        blocked.push(task);
        break;
      case "in_progress":
        in_progress.push(task);
        break;
      case "todo":
        todo.push(task);
        break;
      case "done":
        done.push(task);
        break;
    }
  }

  return {
    byState: {
      blocked,
      in_progress,
      todo,
      done: done.slice(0, DASHBOARD_DONE_LIMIT),
    },
    totalDone: done.length,
  };
}

/** React bubbles events from portaled children, such as a chip's image dialog, into the card. */
function isFromOutside(event: SyntheticEvent<HTMLElement>): boolean {
  return !(event.target instanceof Node) || !event.currentTarget.contains(event.target);
}

function handleMarkdownCopy(event: ReactClipboardEvent<HTMLElement>): void {
  if (isFromOutside(event)) return;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return;
  const payload = chatMarkdownClipboardPayload(selection);
  if (!payload) return;
  event.preventDefault();
  event.clipboardData.setData("text/plain", payload.text);
  event.clipboardData.setData("text/html", payload.html);
}

function ProjectFilterBar(props: {
  readonly projects: ReadonlyArray<string>;
  readonly activeProject: string | null;
  readonly onSelect: (project: string | null) => void;
}) {
  if (props.projects.length === 0) return null;
  return (
    <div
      role="group"
      aria-label="Filter tasks by project"
      className="flex flex-wrap items-center gap-1.5"
    >
      <button
        type="button"
        aria-pressed={props.activeProject === null}
        onClick={() => props.onSelect(null)}
        className={cn(
          "rounded-full px-2.5 py-0.5 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          props.activeProject === null
            ? "bg-primary font-medium text-primary-foreground"
            : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground",
        )}
      >
        All
      </button>
      {props.projects.map((project) => {
        const active = props.activeProject === project;
        return (
          <button
            key={project}
            type="button"
            aria-pressed={active}
            onClick={() => props.onSelect(active ? null : project)}
            className={cn(
              "rounded-full px-2.5 py-0.5 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              active
                ? "bg-primary font-medium text-primary-foreground"
                : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {project}
          </button>
        );
      })}
    </div>
  );
}

function TaskHoverPreview(props: { readonly task: DashboardTask }) {
  const { task } = props;
  const hasAsk = task.state === "blocked" && task.ask !== null;
  const hasStatus = task.status !== null;
  return (
    <div className="space-y-1 text-left">
      {hasAsk ? (
        <p className="leading-snug text-popover-foreground">
          <span className="mr-1.5 font-semibold text-warning-foreground">Ask</span>
          {task.ask}
        </p>
      ) : null}
      {hasStatus ? (
        <p className="leading-snug text-popover-foreground">{task.status}</p>
      ) : !hasAsk ? (
        <p className="leading-snug text-muted-foreground">No status update yet</p>
      ) : null}
      <p className="text-2xs text-muted-foreground tabular-nums">
        Updated <RelativeTime timestamp={task.updatedAt} />
        {task.projects.length > 0 ? ` · ${task.projects.join(", ")}` : ""}
      </p>
    </div>
  );
}

function TaskRow(props: {
  readonly threadRef: ScopedThreadRef;
  readonly task: DashboardTask;
  readonly expanded: boolean;
  readonly onToggle: (taskId: string) => void;
}) {
  const { task, expanded } = props;
  const hasBody = task.body.trim() !== "";
  const titleButton = (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={() => props.onToggle(task.id)}
      className={cn(
        "group flex w-full items-start justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm leading-snug text-foreground transition-colors outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        expanded && "bg-accent/40 font-medium",
      )}
    >
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{task.title}</span>
      {expanded ? (
        <ChevronDown
          aria-hidden="true"
          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
        />
      ) : (
        <ChevronRight
          aria-hidden="true"
          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/60 transition-colors group-hover:text-muted-foreground"
        />
      )}
    </button>
  );

  return (
    <li
      data-task-id={task.id}
      tabIndex={-1}
      className="rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <Tooltip disabled={expanded}>
        <TooltipTrigger render={titleButton} />
        <TooltipPopup align="start" side="top">
          <TaskHoverPreview task={task} />
        </TooltipPopup>
      </Tooltip>
      {expanded ? (
        <div className="mt-1 mb-1.5 ml-2 space-y-2 border-l border-border/70 pl-2.5 text-sm">
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            {task.projects.map((project) => (
              <span
                key={project}
                className="rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground"
              >
                {project}
              </span>
            ))}
            <span className="tabular-nums">
              Updated <RelativeTime timestamp={task.updatedAt} />
            </span>
          </div>
          <div
            {...dashboardCitationSourceProps(props.threadRef, task.id)}
            onCopy={handleMarkdownCopy}
            className="space-y-2"
          >
            {task.ask !== null ? (
              <p className="rounded-r-md border-l-2 border-l-warning bg-warning-surface px-2.5 py-1.5 text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]">
                <span className="mr-1.5 font-semibold text-warning-foreground">Ask</span>
                {task.ask}
              </p>
            ) : null}
            {task.status !== null ? (
              <p className="text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                <span className="mr-1.5 font-medium text-foreground/80">Status</span>
                {task.status}
              </p>
            ) : null}
            {hasBody ? (
              <div className="chat-markdown min-w-0 text-foreground text-sm leading-relaxed [overflow-wrap:anywhere]">
                <DashboardMarkdown text={task.body} />
              </div>
            ) : task.ask === null && task.status === null ? (
              <p className="text-xs text-muted-foreground">No additional details.</p>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}

function TaskSectionCard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly state: DashboardTaskState;
  readonly tasks: ReadonlyArray<DashboardTask>;
  readonly totalCount: number;
  readonly expandedIds: ReadonlySet<string>;
  readonly onToggleTask: (taskId: string) => void;
  readonly collapsible?: boolean;
  readonly collapsed?: boolean;
  readonly onToggleSection?: (() => void) | undefined;
}) {
  const { state, tasks, totalCount, collapsible = false, collapsed = false } = props;
  const title = DASHBOARD_TASK_STATE_TITLES[state];
  const countLabel =
    totalCount > tasks.length ? `${tasks.length} / ${totalCount}` : `${tasks.length}`;

  const headerContent = (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        {collapsible ? (
          collapsed ? (
            <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          )
        ) : null}
        <span
          aria-hidden="true"
          className={cn("size-1.5 shrink-0 rounded-full", STATE_DOT_CLASS[state])}
        />
        <h3 className="font-medium text-foreground/85">{title}</h3>
      </span>
      <span className="shrink-0 tabular-nums text-muted-foreground">{countLabel}</span>
    </>
  );

  return (
    <section
      aria-label={title}
      data-state-section={state}
      className={cn(
        "rounded-lg border bg-card px-3 py-2",
        state === "blocked" && tasks.length > 0 && "border-l-2 border-l-warning",
      )}
    >
      {collapsible ? (
        <button
          type="button"
          aria-expanded={!collapsed}
          onClick={props.onToggleSection}
          className={cn(
            "flex w-full items-center justify-between gap-2 rounded-sm text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
            !collapsed && "mb-1.5",
          )}
        >
          {headerContent}
        </button>
      ) : (
        <header className="mb-1.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
          {headerContent}
        </header>
      )}
      {collapsed ? null : tasks.length === 0 ? (
        <p className="px-2 py-1 text-xs text-muted-foreground">(empty)</p>
      ) : (
        <ul className="-mx-2 space-y-0.5">
          {tasks.map((task) => (
            <TaskRow
              key={task.id}
              threadRef={props.threadRef}
              task={task}
              expanded={props.expandedIds.has(task.id)}
              onToggle={props.onToggleTask}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** Interactive machine-wide task board grouped by state with project filter, hover preview, and expand. */
export function TaskDashboardBoard(props: {
  readonly threadRef: ScopedThreadRef;
  readonly dashboard: TaskDashboardSnapshot;
  readonly onCite: CiteAssistantText;
  readonly initialExpandedIds?: ReadonlyArray<string>;
}) {
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(props.initialExpandedIds ?? []),
  );
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);

  const attachViewport = (element: HTMLDivElement) => {
    setViewport(element);
    return () => releaseDashboardCitationViewport(element);
  };

  const toggleTask = (taskId: string) => {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  if (!props.dashboard.configured) {
    return (
      <div className="flex min-h-0 flex-1 flex-col p-3">
        <section className="rounded-lg border bg-card px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
          <p className="font-medium text-foreground">No tasks folder configured</p>
          <p className="mt-1">
            Set{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-foreground">
              T3CODE_TASK_BOARD_DIR
            </code>{" "}
            on the server to a folder of{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-foreground">t-&lt;n&gt;.md</code>{" "}
            files with YAML frontmatter (
            <code className="rounded bg-muted px-1 py-0.5 text-foreground">id</code>,{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-foreground">title</code>,{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-foreground">state</code>,{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-foreground">created_at</code>,{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-foreground">updated_at</code>, plus{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-foreground">ask</code> when{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-foreground">blocked</code>) and a
            Markdown body.
          </p>
        </section>
      </div>
    );
  }

  const projects = projectLabels(props.dashboard.tasks);
  const activeProject =
    selectedProject !== null && projects.includes(selectedProject) ? selectedProject : null;
  const { byState, totalDone } = groupVisibleTasks(props.dashboard.tasks, activeProject);

  return (
    <TooltipProvider delay={150}>
      <TooltipScrollDismissArea className="flex min-h-0 flex-1 flex-col">
        <div
          ref={attachViewport}
          data-assistant-citation-viewport="true"
          className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3"
        >
          <ProjectFilterBar
            projects={projects}
            activeProject={activeProject}
            onSelect={setSelectedProject}
          />
          {DASHBOARD_TASK_STATES.map((state) => {
            const isDone = state === "done";
            const tasks = byState[state];
            return (
              <TaskSectionCard
                key={state}
                threadRef={props.threadRef}
                state={state}
                tasks={tasks}
                totalCount={isDone ? totalDone : tasks.length}
                expandedIds={expandedIds}
                onToggleTask={toggleTask}
                collapsible={isDone}
                collapsed={isDone && !doneExpanded}
                onToggleSection={isDone ? () => setDoneExpanded((open) => !open) : undefined}
              />
            );
          })}
          <AssistantSelectionToolbar
            viewport={viewport}
            threadRef={props.threadRef}
            onCite={props.onCite}
          />
        </div>
      </TooltipScrollDismissArea>
    </TooltipProvider>
  );
}

export function TaskDashboardPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onCite: CiteAssistantText;
}) {
  const { environmentId } = props.threadRef;
  const configs = useAtomValue(environmentServerConfigsAtom);
  const canReadFilesystem = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const supported = configs.get(environmentId)?.environment.capabilities.taskDashboard === true;
  const query = useEnvironmentQuery(
    supported && canReadFilesystem ? taskDashboard({ environmentId, input: {} }) : null,
  );

  if (!supported) {
    return (
      <p className="p-3 text-muted-foreground text-xs">
        Dashboard is not available on this server.
      </p>
    );
  }
  if (!canReadFilesystem) {
    return (
      <p className="p-3 text-muted-foreground text-xs">
        This session does not have filesystem read access for the Dashboard.
      </p>
    );
  }
  if (query.data === null) {
    return query.error === null ? null : (
      <p className="p-3 text-muted-foreground text-sm">{query.error}</p>
    );
  }
  return (
    <DashboardLinkScope value={{ threadRef: props.threadRef, cwd: undefined }}>
      <TaskDashboardBoard
        threadRef={props.threadRef}
        dashboard={query.data}
        onCite={props.onCite}
      />
    </DashboardLinkScope>
  );
}
