import { request } from "@t3tools/client-runtime/rpc";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  ANYTASK_WS_METHODS,
  type AnytaskState,
  type AnytaskSummary,
  AnytaskTaskId,
  EnvironmentId,
  rollupAnytaskThreadStatuses,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { create } from "zustand";

import { connectionAtomRuntime } from "../../connection/runtime";

export const DONE_DISPLAY_LIMIT = 10;
export const BOARD_POLL_INTERVAL_MS = 5_000;
export const UNAVAILABLE_POLL_INTERVAL_MS = 30_000;

export const EMPTY_ANYTASK_INPUT = {} as const;

export const SECTION_DEFAULT_OPEN: Readonly<Record<AnytaskState, boolean>> = {
  blocked: true,
  in_progress: true,
  todo: true,
  done: false,
};

/** Stable UI identity for a task instance so reusing a deleted ID never inherits old state. */
export function taskIdentityKey(task: Pick<AnytaskSummary, "id" | "createdAt">): string {
  return `${task.id}\u0000${task.createdAt}`;
}

interface TaskboardUiState {
  readonly selectedProjectByEnv: Readonly<Record<string, string | null>>;
  /** At most one open task per environment, keyed by `taskIdentityKey`. */
  readonly expandedTaskKeyByEnv: Readonly<Record<string, string | null>>;
  readonly detailsExpandedTaskKeysByEnv: Readonly<Record<string, Readonly<Record<string, true>>>>;
  readonly sectionOpenByEnv: Readonly<
    Record<string, Readonly<Partial<Record<AnytaskState, boolean>>>>
  >;
  readonly setSelectedProject: (environmentId: EnvironmentId, project: string | null) => void;
  /** Opens `taskKey`, or closes it when it is already open. Either way Details starts collapsed. */
  readonly toggleTaskExpanded: (environmentId: EnvironmentId, taskKey: string) => void;
  readonly collapseTask: (environmentId: EnvironmentId) => void;
  readonly toggleTaskDetailsExpanded: (environmentId: EnvironmentId, taskKey: string) => void;
  readonly toggleSectionOpen: (environmentId: EnvironmentId, state: AnytaskState) => void;
}

const EMPTY_DETAILS: Readonly<Record<string, true>> = {};

/**
 * In-memory UI state scoped by environment so switching right-panel tabs or moving tasks between
 * sections preserves filters, the open task, open Details, and section states per host.
 */
export const useTaskboardUiStore = create<TaskboardUiState>((set) => ({
  selectedProjectByEnv: {},
  expandedTaskKeyByEnv: {},
  detailsExpandedTaskKeysByEnv: {},
  sectionOpenByEnv: {},
  setSelectedProject: (environmentId, project) =>
    set((state) => ({
      selectedProjectByEnv: {
        ...state.selectedProjectByEnv,
        [environmentId]: project,
      },
    })),
  toggleTaskExpanded: (environmentId, taskKey) =>
    set((state) => ({
      expandedTaskKeyByEnv: {
        ...state.expandedTaskKeyByEnv,
        [environmentId]: state.expandedTaskKeyByEnv[environmentId] === taskKey ? null : taskKey,
      },
      detailsExpandedTaskKeysByEnv: {
        ...state.detailsExpandedTaskKeysByEnv,
        [environmentId]: EMPTY_DETAILS,
      },
    })),
  collapseTask: (environmentId) =>
    set((state) => ({
      expandedTaskKeyByEnv: { ...state.expandedTaskKeyByEnv, [environmentId]: null },
      detailsExpandedTaskKeysByEnv: {
        ...state.detailsExpandedTaskKeysByEnv,
        [environmentId]: EMPTY_DETAILS,
      },
    })),
  toggleTaskDetailsExpanded: (environmentId, taskKey) =>
    set((state) => {
      const current = state.detailsExpandedTaskKeysByEnv[environmentId] ?? EMPTY_DETAILS;
      if (current[taskKey]) {
        const { [taskKey]: _removed, ...rest } = current;
        return {
          detailsExpandedTaskKeysByEnv: {
            ...state.detailsExpandedTaskKeysByEnv,
            [environmentId]: rest,
          },
        };
      }
      return {
        detailsExpandedTaskKeysByEnv: {
          ...state.detailsExpandedTaskKeysByEnv,
          [environmentId]: { ...current, [taskKey]: true },
        },
      };
    }),
  toggleSectionOpen: (environmentId, sectionState) =>
    set((state) => {
      const current = state.sectionOpenByEnv[environmentId] ?? {};
      const isOpen = current[sectionState] ?? SECTION_DEFAULT_OPEN[sectionState];
      return {
        sectionOpenByEnv: {
          ...state.sectionOpenByEnv,
          [environmentId]: {
            ...current,
            [sectionState]: !isOpen,
          },
        },
      };
    }),
}));

const EMPTY_THREAD_ROLLUP: Readonly<Record<string, AnytaskState>> = {};

function threadRollupEqual(
  left: Readonly<Record<string, AnytaskState>>,
  right: Readonly<Record<string, AnytaskState>>,
): boolean {
  if (left === right) return true;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false;
  }
  return true;
}

const retainedThreadRollupFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<Readonly<Record<string, AnytaskState>>>(EMPTY_THREAD_ROLLUP).pipe(
    Atom.keepAlive,
    Atom.withLabel(`environment-data:anytask-thread-rollup:${environmentId}`),
  ),
);

export function anytaskThreadRollupAtom(environmentId: EnvironmentId) {
  return retainedThreadRollupFamily(environmentId);
}

const baseAnytaskBoardAtom = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:anytask-board",
  tag: ANYTASK_WS_METHODS.getBoard,
  staleTimeMs: 0,
  onAnswer: (target, snapshot, registry) =>
    Effect.sync(() => {
      const rollupAtom = retainedThreadRollupFamily(target.environmentId);
      const current = registry.get(rollupAtom);
      if (snapshot.status === "ready") {
        const next = snapshot.threadRollup ?? rollupAnytaskThreadStatuses(snapshot.tasks);
        if (!threadRollupEqual(current, next)) {
          registry.set(rollupAtom, next);
        }
      } else if (snapshot.status === "unavailable" && current !== EMPTY_THREAD_ROLLUP) {
        registry.set(rollupAtom, EMPTY_THREAD_ROLLUP);
      }
    }),
});

/**
 * Schedules the next poll only after the current request settles so slow CLI calls can finish
 * (or hit the server's active-only fallback) without being interrupted mid-flight.
 */
const pollingAnytaskBoardFamily = Atom.family((environmentId: EnvironmentId) => {
  const base = baseAnytaskBoardAtom({ environmentId, input: EMPTY_ANYTASK_INPUT });
  return Atom.transform(
    base,
    (get) => {
      const value = get(base);
      if (!value.waiting) {
        const snapshot = AsyncResult.getOrElse(value, () => null);
        const delayMs =
          snapshot?.status === "unavailable"
            ? UNAVAILABLE_POLL_INTERVAL_MS
            : BOARD_POLL_INTERVAL_MS;
        const handle = setTimeout(() => get.refresh(base), delayMs);
        get.addFinalizer(() => clearTimeout(handle));
      }
      return value;
    },
    { initialValueTarget: base },
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:anytask-board:${environmentId}`));
});

export function anytaskBoardAtom(target: {
  readonly environmentId: EnvironmentId;
  readonly input: typeof EMPTY_ANYTASK_INPUT;
}) {
  return pollingAnytaskBoardFamily(target.environmentId);
}

const baseAnytaskTaskDetailAtom = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:anytask-task-detail",
  staleTimeMs: Number.POSITIVE_INFINITY,
  execute: (input: { readonly id: AnytaskTaskId; readonly createdAt: string }) =>
    request(ANYTASK_WS_METHODS.readTask, { id: input.id }),
});

// Keyed per registry and base cache atom so wrapper eviction never loses updates seen while unmounted.
const lastSeenTaskUpdatedAtByRegistry = new WeakMap<
  AtomRegistry.AtomRegistry,
  WeakMap<object, string>
>();

const taskDetailFamily = Atom.family((key: string) => {
  const [rawEnvironmentId = "", rawId = "", createdAt = ""] = key.split("\u0000");
  const environmentId = EnvironmentId.make(rawEnvironmentId);
  const id = AnytaskTaskId.make(rawId);
  const base = baseAnytaskTaskDetailAtom({
    environmentId,
    input: { id, createdAt },
  });
  return Atom.transform(
    base,
    (get) => {
      const result = get(anytaskBoardAtom({ environmentId, input: EMPTY_ANYTASK_INPUT }));
      const snapshot = AsyncResult.getOrElse(result, () => null);
      const task = snapshot?.tasks.find(
        (item) => item.id === id && (createdAt === "" || item.createdAt === createdAt),
      );
      if (task !== undefined) {
        const current = get.once(base);
        let seenByAtom = lastSeenTaskUpdatedAtByRegistry.get(get.registry);
        if (seenByAtom === undefined) {
          seenByAtom = new WeakMap();
          lastSeenTaskUpdatedAtByRegistry.set(get.registry, seenByAtom);
        }
        const previous = seenByAtom.get(base);
        seenByAtom.set(base, task.updatedAt);
        const cachedDetail = AsyncResult.getOrElse(current, () => null);
        const isFreshBuild = Option.isNone(get.self()) && current._tag === "Initial";
        const updatedSinceLastSeen = previous !== undefined && previous !== task.updatedAt;
        const staleCachedDetail =
          previous === undefined &&
          cachedDetail?.status === "ok" &&
          cachedDetail.detail !== null &&
          cachedDetail.detail.updatedAt !== task.updatedAt;
        if (!isFreshBuild && (updatedSinceLastSeen || staleCachedDetail)) {
          get.refresh(base);
        }
      }
      return get(base);
    },
    { initialValueTarget: base },
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:anytask-task-detail:${key}`));
});

export function anytaskTaskDetailAtom(target: {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly id: AnytaskTaskId };
  readonly createdAt?: string;
}) {
  return taskDetailFamily(
    `${target.environmentId}\u0000${target.input.id}\u0000${target.createdAt ?? ""}`,
  );
}

export interface AnytaskSectionDefinition {
  readonly state: AnytaskState;
  readonly label: string;
}

const ANYTASK_SECTIONS: ReadonlyArray<AnytaskSectionDefinition> = [
  { state: "blocked", label: "Blocked" },
  { state: "in_progress", label: "In progress" },
  { state: "todo", label: "Todo" },
  { state: "done", label: "Done" },
];

export interface AnytaskSectionGroup {
  readonly state: AnytaskState;
  readonly label: string;
  readonly items: ReadonlyArray<AnytaskSummary>;
  readonly totalCount: number;
  readonly totalCountAtLeast: boolean;
}

interface AnytaskProjectCount {
  readonly project: string;
  readonly activeCount: number;
}

export function collectAnytaskProjects(
  tasks: ReadonlyArray<AnytaskSummary>,
  selectedProject: string | null = null,
): ReadonlyArray<AnytaskProjectCount> {
  const activeCounts = new Map<string, number>();
  for (const task of tasks) {
    const increment = task.state === "done" ? 0 : 1;
    for (const project of new Set(task.projects)) {
      activeCounts.set(project, (activeCounts.get(project) ?? 0) + increment);
    }
  }
  if (selectedProject !== null && !activeCounts.has(selectedProject)) {
    activeCounts.set(selectedProject, 0);
  }
  return Array.from(activeCounts, ([project, activeCount]) => ({ project, activeCount })).toSorted(
    (left, right) =>
      right.activeCount - left.activeCount || left.project.localeCompare(right.project),
  );
}

function filterAnytaskSummaries(
  tasks: ReadonlyArray<AnytaskSummary>,
  selectedProject: string | null,
): ReadonlyArray<AnytaskSummary> {
  if (selectedProject === null) return tasks;
  return tasks.filter((task) => task.projects.includes(selectedProject));
}

export function groupAnytaskSections(
  tasks: ReadonlyArray<AnytaskSummary>,
  totalDoneCount: number | null,
  selectedProject: string | null,
): ReadonlyArray<AnytaskSectionGroup> {
  const doneInWire = tasks.reduce((count, task) => (task.state === "done" ? count + 1 : count), 0);
  const doneTruncatedOnWire = totalDoneCount === null || doneInWire < totalDoneCount;

  // Preserve the server's exact timestamp + task-ID ordering across filtering and state grouping.
  const filtered = filterAnytaskSummaries(tasks, selectedProject);
  const byState: Record<AnytaskState, Array<AnytaskSummary>> = {
    blocked: [],
    in_progress: [],
    todo: [],
    done: [],
  };
  for (const task of filtered) {
    byState[task.state].push(task);
  }
  return ANYTASK_SECTIONS.map((section) => {
    const items = byState[section.state];
    if (section.state === "done") {
      const totalCount =
        selectedProject === null && totalDoneCount !== null
          ? Math.max(items.length, totalDoneCount)
          : items.length;
      return {
        ...section,
        items: items.slice(0, DONE_DISPLAY_LIMIT),
        totalCount,
        totalCountAtLeast: selectedProject !== null && doneTruncatedOnWire && items.length > 0,
      };
    }
    return {
      ...section,
      items,
      totalCount: items.length,
      totalCountAtLeast: false,
    };
  });
}

export function formatRelativeAge(isoTimestamp: string, nowMs: number = Date.now()): string {
  const parsed = Date.parse(isoTimestamp);
  if (!Number.isFinite(parsed)) return "";
  const diffSeconds = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSeconds < 60) return "just now";
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  return new Date(parsed).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/**
 * The index of the last pill on the wrapped row that holds `selectedIndex`, found by packing
 * pill widths into rows the way `flex-wrap` does. The detail tray goes right after that pill.
 */
export function computeRowEndIndex(
  widths: ReadonlyArray<number>,
  gap: number,
  containerWidth: number,
  selectedIndex: number,
): number {
  // Absorbs float sum drift without packing a pill the browser wraps onto the next row.
  const tolerance = 0.05;
  let rowStart = 0;
  let lineWidth = 0;
  for (let index = 0; index < widths.length; index += 1) {
    const width = widths[index]!;
    if (index > rowStart && lineWidth + gap + width > containerWidth + tolerance) {
      if (selectedIndex < index) return index - 1;
      rowStart = index;
      lineWidth = width;
    } else {
      lineWidth = index === rowStart ? width : lineWidth + gap + width;
    }
  }
  return widths.length - 1;
}
