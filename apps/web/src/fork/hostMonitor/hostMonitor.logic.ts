import type {
  HostMonitorCgroup,
  HostMonitorMetricTriplet,
  HostMonitorMode,
  HostMonitorProcess,
  HostMonitorSnapshot,
} from "@t3tools/contracts/fork/hostMonitor";

export type ProcessSortBy = "cpu" | "memory" | "uptime" | "pid" | "name";
export type SortDirection = "asc" | "desc";
export type ProcessGroupMode = "processes" | "programs" | "cgroups";

/** `cpu` is `null` until the server has two samples of the process. */
export interface ProcessMetrics {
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

export interface ProcessListOptions {
  readonly sortBy: ProcessSortBy;
  readonly sortDir: SortDirection;
  readonly searchQuery: string;
}

export interface GroupedProcessListOptions {
  readonly groupBy: Exclude<ProcessGroupMode, "processes">;
  readonly sortBy: ProcessSortBy;
  readonly sortDir: SortDirection;
  readonly searchQuery: string;
  readonly expandedGroupKeys: ReadonlySet<string>;
  readonly cgroups: ReadonlyArray<HostMonitorCgroup>;
  readonly mode: HostMonitorMode;
}

export interface GroupedProcessList {
  readonly items: ReadonlyArray<ProcessTableItem>;
  readonly groupCount: number;
}

export interface FocusedTreeOptions {
  readonly targetKey: string;
  readonly sortBy: ProcessSortBy;
  readonly sortDir: SortDirection;
  readonly collapsedKeys: ReadonlySet<string>;
}

export interface FocusedProcessTree {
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

export interface CommandDisplay {
  readonly program: string;
  readonly args: string;
}

function pathBasename(path: string): string {
  return path.split("/").findLast((segment) => segment.length > 0) ?? path;
}

function basenameSegmentStart(path: string): number {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end -= 1;
  return path.lastIndexOf("/", end - 1) + 1;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function matchesComm(basename: string, comm: string, commTruncated: boolean): boolean {
  if (comm === "") return false;
  if (basename === comm) return true;
  // Linux /proc/<pid>/stat truncates comm to 15 UTF-8 bytes.
  return commTruncated && basename.startsWith(comm);
}

function stopsPathScan(token: string): boolean {
  return (
    token.startsWith("/") ||
    token.startsWith("./") ||
    token.startsWith("../") ||
    token.includes("://") ||
    (token.startsWith("-") && token.length > 1) ||
    (token.includes("=") && !token.includes("/"))
  );
}

/** The executable's basename and its arguments, read from the command line when it has one. */
export function splitCommandDisplay(command: string, fallbackName: string): CommandDisplay {
  const trimmed = command.trim();
  if (trimmed === "") return { program: fallbackName, args: "" };
  const trimmedComm = fallbackName.trim();
  if (trimmedComm !== "" && trimmed === trimmedComm) return { program: trimmed, args: "" };
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close > 0) {
      return { program: trimmed.slice(0, close + 1), args: trimmed.slice(close + 1).trim() };
    }
  }

  // Keep raw fallbackName (including any trailing space) so a 15-byte Linux comm like
  // "My Application " still requires the space and following word in the executable basename.
  const comm = trimmedComm === "" ? "" : fallbackName;
  const commTruncated = comm !== "" && utf8ByteLength(comm) === 15;
  const firstMatch = /^\S+/.exec(trimmed)!;
  const firstToken = firstMatch[0];

  if (!firstToken.includes("/")) {
    if (comm !== "" && trimmed.startsWith(comm)) {
      if (/\s/.test(trimmed[comm.length]!)) {
        return { program: comm.trimEnd(), args: trimmed.slice(comm.length).trim() };
      }
      if (commTruncated) {
        const restSpace = trimmed.slice(comm.length).search(/\s/);
        const end = restSpace === -1 ? trimmed.length : comm.length + restSpace;
        return { program: trimmed.slice(0, end), args: trimmed.slice(end).trim() };
      }
    }
    return { program: firstToken, args: trimmed.slice(firstToken.length).trim() };
  }

  let matchedSegmentStart = -1;
  let matchedEnd: number | null = null;
  let tokenIndex = 0;
  for (const match of trimmed.matchAll(/\S+/g)) {
    const token = match[0];
    const end = match.index + token.length;
    if (tokenIndex > 0 && stopsPathScan(token)) break;
    const candidate = trimmed.slice(0, end);
    const segmentStart = basenameSegmentStart(candidate);
    if (
      segmentStart > matchedSegmentStart &&
      matchesComm(pathBasename(candidate), comm, commTruncated)
    ) {
      matchedSegmentStart = segmentStart;
      matchedEnd = end;
    }
    tokenIndex += 1;
  }

  const end = matchedEnd ?? firstToken.length;
  return {
    program: pathBasename(trimmed.slice(0, end)),
    args: trimmed.slice(end).trim(),
  };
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
  const pids = [...parent.keys()].toSorted((left, right) => left - right);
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
  const postOrder: MutableNode[] = [];
  const stack = [...roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    postOrder.push(node);
    stack.push(...node.children);
  }
  for (const node of postOrder.toReversed()) {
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
      splitCommandDisplay(left.process.command, left.process.name).program.localeCompare(
        splitCommandDisplay(right.process.command, right.process.name).program,
      ) || left.process.command.localeCompare(right.process.command);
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

function collectAllNodes(forest: ReadonlyArray<ProcessNode>): ProcessNode[] {
  const all: ProcessNode[] = [];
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
    .toSorted((left, right) => compareNodes(left, right, options.sortBy, options.sortDir, false))
    .map((node) => toFlatLeafRow(node, 0));
}

function cgroupSegments(path: string): ReadonlyArray<string> {
  if (path === "/") return ["/"];
  const parts = path.split("/").filter((segment) => segment.length > 0);
  return parts.length > 0 ? parts : ["/"];
}

function isSystemdUnitSegment(segment: string): boolean {
  return segment.endsWith(".scope") || segment.endsWith(".service") || segment.endsWith(".slice");
}

function initialCgroupLabelDepth(segments: ReadonlyArray<string>): number {
  if (segments.length < 2) return 1;
  const leaf = segments.at(-1)!;
  const parent = segments.at(-2)!;
  if (!isSystemdUnitSegment(leaf) && (parent.endsWith(".scope") || parent.endsWith(".service"))) {
    return 2;
  }
  return 1;
}

/** Shortens cgroup paths to their leaf segment (plus parent unit for delegated sub-cgroups), adding ancestors only to break collisions. */
export function formatCgroupLabels(paths: ReadonlyArray<string>): Map<string, string> {
  const uniquePaths = [...new Set(paths)];
  const segmentsByPath = new Map<string, ReadonlyArray<string>>();
  const depthByPath = new Map<string, number>();
  const labels = new Map<string, string>();

  for (const path of uniquePaths) {
    const segments = cgroupSegments(path);
    const initialDepth = initialCgroupLabelDepth(segments);
    segmentsByPath.set(path, segments);
    depthByPath.set(path, initialDepth);
    labels.set(path, segments.slice(-initialDepth).join("/"));
  }

  for (;;) {
    const buckets = new Map<string, string[]>();
    for (const path of uniquePaths) {
      const label = labels.get(path)!;
      const list = buckets.get(label);
      if (list === undefined) buckets.set(label, [path]);
      else list.push(path);
    }

    let progressed = false;
    for (const colliding of buckets.values()) {
      if (colliding.length < 2) continue;
      let widenedAny = false;
      for (const path of colliding) {
        const segments = segmentsByPath.get(path)!;
        const depth = depthByPath.get(path)!;
        if (depth < segments.length) {
          const nextDepth = depth + 1;
          depthByPath.set(path, nextDepth);
          labels.set(path, segments.slice(-nextDepth).join("/"));
          widenedAny = true;
          progressed = true;
        }
      }
      if (!widenedAny) {
        for (const path of colliding) {
          labels.set(path, path);
        }
      }
    }
    if (!progressed) break;
  }

  return labels;
}

function summarizeTopPrograms(nodes: ReadonlyArray<ProcessNode>, limit = 3): string {
  const counts = new Map<string, { count: number; rss: number; cpu: number }>();
  for (const node of nodes) {
    const program = splitCommandDisplay(node.process.command, node.process.name).program;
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
    .toSorted(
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
      const program = splitCommandDisplay(node.process.command, node.process.name).program;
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
    const sortedMembers = group.members.toSorted((left, right) =>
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
    const sortedChildren = node.children.toSorted((left, right) =>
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

export interface SnapshotReceipt {
  readonly version: number;
  readonly sampledAt: number;
  readonly receivedAt: number;
}

/** Keeps a snapshot's browser arrival time across `unchanged` polls and cloned objects. */
export function resolveSnapshotReceivedAt(
  previous: SnapshotReceipt | null,
  snapshot: Pick<HostMonitorSnapshot, "version" | "sampledAt">,
  observedAt: number,
): SnapshotReceipt {
  if (
    previous !== null &&
    previous.version === snapshot.version &&
    previous.sampledAt === snapshot.sampledAt
  ) {
    return previous;
  }
  return {
    version: snapshot.version,
    sampledAt: snapshot.sampledAt,
    receivedAt: observedAt,
  };
}
