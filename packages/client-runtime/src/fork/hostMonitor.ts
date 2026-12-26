import type {
  HostMonitorCgroup,
  HostMonitorMetricTriplet,
  HostMonitorMode,
  HostMonitorProcess,
} from "@t3tools/contracts/fork/hostMonitor";

import { formatCgroupLabels, splitCommandDisplay } from "./hostMonitorLabels.ts";

export { splitCommandDisplay };

export type ProcessSortBy = "cpu" | "memory" | "uptime" | "pid" | "name";
export type SortDirection = "asc" | "desc";
export type ProcessGroupMode = "processes" | "programs" | "cgroups";

/** `cpu` is `null` until the server has two samples of the process. */
interface ProcessMetrics {
  readonly cpu: number | null;
  readonly rss: number;
}

export interface ProcessNode {
  readonly key: string;
  readonly process: HostMonitorProcess;
  readonly self: ProcessMetrics;
  readonly subtree: ProcessMetrics;
  readonly descendantCount: number;
  readonly children: ReadonlyArray<ProcessNode>;
}

export interface ProcessLeafRow {
  readonly kind: "process";
  readonly key: string;
  readonly process: HostMonitorProcess;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  readonly isTarget: boolean;
  /** Descendants folded into this row's numbers, or 0 when the row shows only itself. */
  readonly rolledUpCount: number;
  readonly metrics: ProcessMetrics;
}

export interface ProcessGroupRow {
  readonly kind: "group";
  readonly groupBy: Exclude<ProcessGroupMode, "processes">;
  readonly key: string;
  readonly label: string;
  /** Copyable program name or full cgroup path, or `null` for the ungrouped bucket. */
  readonly rawValue: string | null;
  /** Muted inline detail (top programs for cgroup rows). */
  readonly detail: string;
  readonly processCount: number;
  readonly expanded: boolean;
  readonly metrics: ProcessMetrics;
  readonly maxUptimeSeconds: number | null;
}

export type ProcessTableItem = ProcessGroupRow | ProcessLeafRow;

interface ProcessListOptions {
  readonly sortBy: ProcessSortBy;
  readonly sortDir: SortDirection;
  readonly searchQuery: string;
}

interface GroupedProcessListOptions extends ProcessListOptions {
  readonly groupBy: Exclude<ProcessGroupMode, "processes">;
  readonly expandedGroupKeys: ReadonlySet<string>;
  readonly cgroups: ReadonlyArray<HostMonitorCgroup>;
  readonly mode: HostMonitorMode;
}

interface GroupedProcessList {
  readonly items: ReadonlyArray<ProcessTableItem>;
  readonly groupCount: number;
}

interface FocusedTreeOptions {
  readonly targetKey: string;
  readonly sortBy: ProcessSortBy;
  readonly sortDir: SortDirection;
  readonly collapsedKeys: ReadonlySet<string>;
}

interface FocusedProcessTree {
  readonly rows: ReadonlyArray<ProcessLeafRow>;
  readonly target: ProcessNode | null;
  readonly totalCount: number;
}

export function metricValue(
  triplet: HostMonitorMetricTriplet | null | undefined,
  mode: HostMonitorMode,
): number | null {
  return triplet?.[mode] ?? null;
}

const programs = new WeakMap<HostMonitorProcess, string>();

function programName(process: HostMonitorProcess): string {
  let program = programs.get(process);
  if (program === undefined) {
    program = splitCommandDisplay(process.command, process.name).program;
    programs.set(process, program);
  }
  return program;
}

function processRowKey(process: Pick<HostMonitorProcess, "pid" | "startTimeTicks">) {
  return `${process.pid}:${process.startTimeTicks}`;
}

interface MutableNode {
  readonly key: string;
  readonly process: HostMonitorProcess;
  readonly self: ProcessMetrics;
  subtree: ProcessMetrics;
  descendantCount: number;
  readonly children: MutableNode[];
}

/** Parents for each pid; a pid cycle is cut at its smallest pid, which becomes a root. */
function resolveParents(processes: ReadonlyArray<HostMonitorProcess>): Map<number, number | null> {
  const byPid = new Set(processes.map((process) => process.pid));
  const parent = new Map<number, number | null>();
  for (const process of processes) {
    parent.set(
      process.pid,
      process.ppid !== process.pid && byPid.has(process.ppid) ? process.ppid : null,
    );
  }
  const pids = [...parent.keys()].sort((left, right) => left - right);
  for (const start of pids) {
    const seen = new Set<number>();
    let current = parent.get(start) ?? null;
    while (current !== null && !seen.has(current)) {
      if (current === start) {
        parent.set(start, null);
        break;
      }
      seen.add(current);
      current = parent.get(current) ?? null;
    }
  }
  return parent;
}

function addMetrics(left: ProcessMetrics, right: ProcessMetrics): ProcessMetrics {
  return {
    cpu: left.cpu === null ? right.cpu : right.cpu === null ? left.cpu : left.cpu + right.cpu,
    rss: left.rss + right.rss,
  };
}

function combinedProcessCpu(process: HostMonitorProcess, mode: HostMonitorMode): number | null {
  const selfCpu = metricValue(process.cpuPercent, mode);
  const childrenCpu = metricValue(process.childrenCpuPercent, mode);
  if (selfCpu === null) return childrenCpu;
  if (childrenCpu === null) return selfCpu;
  return selfCpu + childrenCpu;
}

/** A forest of processes by parent pid, with each subtree's totals computed bottom-up. */
export function buildProcessTree(
  processes: ReadonlyArray<HostMonitorProcess>,
  mode: HostMonitorMode,
): ReadonlyArray<ProcessNode> {
  const unique = new Map<number, HostMonitorProcess>();
  for (const process of processes) unique.set(process.pid, process);
  const list = [...unique.values()];
  const parents = resolveParents(list);
  const nodes = new Map<number, MutableNode>();
  for (const process of list) {
    const self: ProcessMetrics = {
      cpu: combinedProcessCpu(process, mode),
      rss: metricValue(process.rssBytes, mode) ?? 0,
    };
    nodes.set(process.pid, {
      key: processRowKey(process),
      process,
      self,
      subtree: self,
      descendantCount: 0,
      children: [],
    });
  }
  const roots: MutableNode[] = [];
  for (const node of nodes.values()) {
    const parentPid = parents.get(node.process.pid) ?? null;
    const parent = parentPid === null ? undefined : nodes.get(parentPid);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  for (const node of collectAllNodes(roots).reverse()) {
    for (const child of node.children) {
      node.subtree = addMetrics(node.subtree, child.subtree);
      node.descendantCount += 1 + child.descendantCount;
    }
  }
  return roots;
}

function compareNullableNumber(
  leftValue: number | null,
  rightValue: number | null,
  leftPid: number,
  rightPid: number,
  sign: number,
): number {
  // Unmeasured values go last in either direction.
  if (leftValue === rightValue) return leftPid - rightPid;
  if (leftValue === null) return 1;
  if (rightValue === null) return -1;
  return sign * (leftValue - rightValue);
}

function compareNodes(
  left: ProcessNode,
  right: ProcessNode,
  sortBy: ProcessSortBy,
  sortDir: SortDirection,
  useSubtree: boolean,
): number {
  const sign = sortDir === "asc" ? 1 : -1;
  if (sortBy === "pid") return sign * (left.process.pid - right.process.pid);
  if (sortBy === "name") {
    const byName =
      programName(left.process).localeCompare(programName(right.process)) ||
      left.process.command.localeCompare(right.process.command);
    return byName === 0 ? left.process.pid - right.process.pid : sign * byName;
  }
  if (sortBy === "uptime") {
    return compareNullableNumber(
      left.process.uptimeSeconds,
      right.process.uptimeSeconds,
      left.process.pid,
      right.process.pid,
      sign,
    );
  }
  const leftMetrics = useSubtree ? left.subtree : left.self;
  const rightMetrics = useSubtree ? right.subtree : right.self;
  return compareNullableNumber(
    sortBy === "cpu" ? leftMetrics.cpu : leftMetrics.rss,
    sortBy === "cpu" ? rightMetrics.cpu : rightMetrics.rss,
    left.process.pid,
    right.process.pid,
    sign,
  );
}

function matchesQuery(process: HostMonitorProcess, query: string): boolean {
  return (
    process.name.toLowerCase().includes(query) ||
    process.command.toLowerCase().includes(query) ||
    (process.user?.toLowerCase().includes(query) ?? false) ||
    (process.cgroup?.toLowerCase().includes(query) ?? false) ||
    String(process.pid).includes(query)
  );
}

function collectAllNodes<T extends { readonly children: ReadonlyArray<T> }>(
  forest: ReadonlyArray<T>,
): T[] {
  const all: T[] = [];
  const stack = [...forest];
  while (stack.length > 0) {
    const node = stack.pop()!;
    all.push(node);
    stack.push(...node.children);
  }
  return all;
}

function toFlatLeafRow(node: ProcessNode, depth: number): ProcessLeafRow {
  return {
    kind: "process",
    key: node.key,
    process: node.process,
    depth,
    hasChildren: false,
    expanded: false,
    isTarget: false,
    rolledUpCount: 0,
    metrics: node.self,
  };
}

/** Flat process rows sorted by each process's own metrics and filtered by search query. */
export function flattenProcessList(
  forest: ReadonlyArray<ProcessNode>,
  options: ProcessListOptions,
): ReadonlyArray<ProcessLeafRow> {
  const query = options.searchQuery.trim().toLowerCase();
  const all = collectAllNodes(forest).filter(
    (node) => query === "" || matchesQuery(node.process, query),
  );
  return all
    .sort((left, right) => compareNodes(left, right, options.sortBy, options.sortDir, false))
    .map((node) => toFlatLeafRow(node, 0));
}

function summarizeTopPrograms(nodes: ReadonlyArray<ProcessNode>, limit = 3): string {
  const counts = new Map<string, { count: number; rss: number; cpu: number }>();
  for (const node of nodes) {
    const program = programName(node.process);
    const existing = counts.get(program);
    if (existing === undefined) {
      counts.set(program, { count: 1, rss: node.self.rss, cpu: node.self.cpu ?? 0 });
    } else {
      existing.count += 1;
      existing.rss += node.self.rss;
      existing.cpu += node.self.cpu ?? 0;
    }
  }
  return [...counts.entries()]
    .sort(
      ([leftName, left], [rightName, right]) =>
        right.count - left.count ||
        right.rss - left.rss ||
        right.cpu - left.cpu ||
        leftName.localeCompare(rightName),
    )
    .slice(0, limit)
    .map(([program]) => program)
    .join(", ");
}

interface PendingGroup {
  readonly row: ProcessGroupRow;
  readonly minPid: number;
  readonly members: ReadonlyArray<ProcessNode>;
}

function compareGroupNullableNumber(
  leftValue: number | null,
  rightValue: number | null,
  left: PendingGroup,
  right: PendingGroup,
  sign: number,
): number {
  if (leftValue === rightValue) {
    return (
      left.row.label.localeCompare(right.row.label) || left.row.key.localeCompare(right.row.key)
    );
  }
  if (leftValue === null) return 1;
  if (rightValue === null) return -1;
  return sign * (leftValue - rightValue);
}

function compareGroups(
  left: PendingGroup,
  right: PendingGroup,
  sortBy: ProcessSortBy,
  sortDir: SortDirection,
): number {
  const sign = sortDir === "asc" ? 1 : -1;
  if (sortBy === "name") {
    return (
      sign * left.row.label.localeCompare(right.row.label) ||
      left.row.key.localeCompare(right.row.key)
    );
  }
  if (sortBy === "pid") {
    return compareGroupNullableNumber(left.minPid, right.minPid, left, right, sign);
  }
  if (sortBy === "uptime") {
    return compareGroupNullableNumber(
      left.row.maxUptimeSeconds,
      right.row.maxUptimeSeconds,
      left,
      right,
      sign,
    );
  }
  return compareGroupNullableNumber(
    sortBy === "cpu" ? left.row.metrics.cpu : left.row.metrics.rss,
    sortBy === "cpu" ? right.row.metrics.cpu : right.row.metrics.rss,
    left,
    right,
    sign,
  );
}

/**
 * Groups processes by program name or cgroup path with inline expansion of member processes.
 * In cgroups mode, uses authoritative `cgroups[].cpuPercent` when the full cgroup matches.
 */
export function flattenGroupedProcessList(
  forest: ReadonlyArray<ProcessNode>,
  options: GroupedProcessListOptions,
): GroupedProcessList {
  const query = options.searchQuery.trim().toLowerCase();
  const allNodes = collectAllNodes(forest);

  const totalCountByCgroup = new Map<string, number>();
  const cgroupCpuByPath = new Map<string, number | null>();
  if (options.groupBy === "cgroups") {
    for (const node of allNodes) {
      const cg = node.process.cgroup ?? null;
      if (cg !== null) {
        totalCountByCgroup.set(cg, (totalCountByCgroup.get(cg) ?? 0) + 1);
      }
    }
    for (const entry of options.cgroups) {
      cgroupCpuByPath.set(entry.path, metricValue(entry.cpuPercent, options.mode));
    }
  }

  const buckets = new Map<
    string,
    { readonly rawValue: string | null; readonly members: ProcessNode[] }
  >();
  for (const node of allNodes) {
    if (query !== "" && !matchesQuery(node.process, query)) continue;
    let key: string;
    let rawValue: string | null;
    if (options.groupBy === "programs") {
      const program = programName(node.process);
      key = `program:${program}`;
      rawValue = program;
    } else {
      const cgroup = node.process.cgroup ?? null;
      key = cgroup === null ? "cgroup:none" : `cgroup:${cgroup}`;
      rawValue = cgroup;
    }
    const existing = buckets.get(key);
    if (existing === undefined) buckets.set(key, { rawValue, members: [node] });
    else existing.members.push(node);
  }

  const cgroupLabels =
    options.groupBy === "cgroups" ? formatCgroupLabels([...totalCountByCgroup.keys()]) : null;

  const groups: PendingGroup[] = [];
  for (const [key, bucket] of buckets) {
    let memberCpu: number | null = null;
    let rss = 0;
    let maxUptimeSeconds: number | null = null;
    let minPid = Number.POSITIVE_INFINITY;
    for (const node of bucket.members) {
      rss += node.self.rss;
      if (node.self.cpu !== null) {
        memberCpu = memberCpu === null ? node.self.cpu : memberCpu + node.self.cpu;
      }
      if (node.process.uptimeSeconds !== null) {
        maxUptimeSeconds =
          maxUptimeSeconds === null
            ? node.process.uptimeSeconds
            : Math.max(maxUptimeSeconds, node.process.uptimeSeconds);
      }
      if (node.process.pid < minPid) minPid = node.process.pid;
    }

    let cpu = memberCpu;
    if (options.groupBy === "cgroups" && bucket.rawValue !== null) {
      const fullGroupMatches = bucket.members.length === totalCountByCgroup.get(bucket.rawValue);
      if (fullGroupMatches) {
        const authoritative = cgroupCpuByPath.get(bucket.rawValue) ?? null;
        if (authoritative !== null) cpu = authoritative;
      }
    }

    const label =
      options.groupBy === "programs"
        ? bucket.rawValue!
        : bucket.rawValue === null
          ? "No cgroup"
          : cgroupLabels!.get(bucket.rawValue)!;

    groups.push({
      minPid,
      members: bucket.members,
      row: {
        kind: "group",
        groupBy: options.groupBy,
        key,
        label,
        rawValue: bucket.rawValue,
        detail: options.groupBy === "cgroups" ? summarizeTopPrograms(bucket.members) : "",
        processCount: bucket.members.length,
        expanded: options.expandedGroupKeys.has(key),
        metrics: { cpu, rss },
        maxUptimeSeconds,
      },
    });
  }

  groups.sort((left, right) => compareGroups(left, right, options.sortBy, options.sortDir));

  const items: ProcessTableItem[] = [];
  for (const group of groups) {
    items.push(group.row);
    if (!group.row.expanded) continue;
    const sortedMembers = [...group.members].sort((left, right) =>
      compareNodes(left, right, options.sortBy, options.sortDir, false),
    );
    for (const member of sortedMembers) {
      items.push(toFlatLeafRow(member, 1));
    }
  }

  return { items, groupCount: groups.length };
}

function findAncestorPath(
  nodes: ReadonlyArray<ProcessNode>,
  targetKey: string,
): ProcessNode[] | null {
  for (const node of nodes) {
    if (node.key === targetKey) return [node];
    const childPath = findAncestorPath(node.children, targetKey);
    if (childPath !== null) return [node, ...childPath];
  }
  return null;
}

/**
 * Single-process lineage tree: ancestors from root to target, the target itself, and its
 * descendants. Subtree totals and counts cover only nodes inside this focused tree.
 */
export function flattenFocusedProcessTree(
  forest: ReadonlyArray<ProcessNode>,
  options: FocusedTreeOptions,
): FocusedProcessTree {
  const path = findAncestorPath(forest, options.targetKey);
  if (path === null) return { rows: [], target: null, totalCount: 0 };

  const target = path.at(-1)!;
  let focusedRoot: ProcessNode = target;
  for (let index = path.length - 2; index >= 0; index -= 1) {
    const ancestor = path[index]!;
    focusedRoot = {
      key: ancestor.key,
      process: ancestor.process,
      self: ancestor.self,
      subtree: addMetrics(ancestor.self, focusedRoot.subtree),
      descendantCount: 1 + focusedRoot.descendantCount,
      children: [focusedRoot],
    };
  }

  const rows: ProcessLeafRow[] = [];
  const walk = (node: ProcessNode, depth: number) => {
    const hasChildren = node.children.length > 0;
    const expanded = hasChildren && !options.collapsedKeys.has(node.key);
    const rolledUp = hasChildren && !expanded;
    rows.push({
      kind: "process",
      key: node.key,
      process: node.process,
      depth,
      hasChildren,
      expanded,
      isTarget: node.key === options.targetKey,
      rolledUpCount: rolledUp ? node.descendantCount : 0,
      metrics: rolledUp ? node.subtree : node.self,
    });
    if (!expanded) return;
    const sortedChildren = [...node.children].sort((left, right) =>
      compareNodes(left, right, options.sortBy, options.sortDir, true),
    );
    for (const child of sortedChildren) {
      walk(child, depth + 1);
    }
  };
  walk(focusedRoot, 0);
  return {
    rows,
    target,
    totalCount: 1 + focusedRoot.descendantCount,
  };
}

export function formatPercent(value: number | null, digits = 0): string {
  return value === null ? "–" : `${value.toFixed(digits)}%`;
}

export function formatDuration(totalSeconds: number | null): string {
  if (totalSeconds === null) return "–";
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

/** Levels at which a gauge turns warning, then error. */
export function pressureLevel(fraction: number | null): "normal" | "warning" | "critical" {
  if (fraction === null) return "normal";
  // Rounded like the shown percent, so a gauge reading 90% is never still yellow.
  const pct = Math.round(fraction * 100);
  if (pct >= 90) return "critical";
  if (pct >= 75) return "warning";
  return "normal";
}
