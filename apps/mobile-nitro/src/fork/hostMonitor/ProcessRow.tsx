import {
  formatPercent,
  type ProcessTableItem,
  splitCommandDisplay,
} from "@t3tools/client-runtime/fork/host-monitor";
import {
  type LoadLevel,
  processCpuLevel,
  processMemoryLevel,
} from "@t3tools/client-runtime/fork/host-monitor-view";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { Text, View } from "nitro-ui-renderer";

import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText } from "../../ui/uikit.ts";
import { loadColor } from "./HostMonitorVitals.tsx";

const MAX_INDENT_DEPTH = 4;
const INDENT = 12;

export const PROCESS_ROW_HEIGHT = 50;
export const CPU_COLUMN = { width: 60 } as const;
export const MEMORY_COLUMN = { width: 68 } as const;

/** One table row as plain values, so an unchanged row is skipped when the next sample arrives. */
export interface ProcessRowData {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly badge: string;
  readonly depth: number;
  /** Whether a tap unfolds the row, and if so whether it is open. */
  readonly fold: "none" | "open" | "closed";
  readonly highlighted: boolean;
  readonly cpu: string;
  readonly cpuLevel: LoadLevel;
  readonly memory: string;
  readonly memoryLevel: LoadLevel;
  /** The pid of a process row, or 0 for a group. */
  readonly pid: number;
  readonly copyLabel: string;
  /** What `copyLabel` copies, or empty for a group without a name. */
  readonly copyValue: string;
}

export function processRowData(
  item: ProcessTableItem,
  options: { readonly inTree: boolean; readonly memoryTotalBytes: number },
): ProcessRowData {
  const metrics = {
    key: item.key,
    cpu: formatPercent(item.metrics.cpu, 1),
    cpuLevel: processCpuLevel(item.metrics.cpu),
    memory: formatBytes(item.metrics.rss),
    memoryLevel: processMemoryLevel(item.metrics.rss, options.memoryTotalBytes),
  };
  if (item.kind === "group") {
    return {
      ...metrics,
      title: item.label,
      detail: item.detail,
      badge: String(item.processCount),
      depth: 0,
      fold: item.expanded ? "open" : "closed",
      highlighted: false,
      pid: 0,
      copyLabel: item.groupBy === "programs" ? "Copy program" : "Copy cgroup path",
      copyValue: item.rawValue ?? "",
    };
  }
  const { program, args } = splitCommandDisplay(item.process.command, item.process.name);
  return {
    ...metrics,
    title: program,
    detail: args,
    badge: item.rolledUpCount > 0 ? `+${item.rolledUpCount}` : "",
    depth: Math.min(item.depth, MAX_INDENT_DEPTH),
    fold: !options.inTree || !item.hasChildren ? "none" : item.expanded ? "open" : "closed",
    highlighted: item.isTarget,
    pid: item.process.pid,
    copyLabel: "Copy command",
    copyValue: item.process.command.trim() || item.process.name,
  };
}

export function sameProcessRow(left: ProcessRowData, right: ProcessRowData): boolean {
  return (Object.keys(left) as Array<keyof ProcessRowData>).every(
    (field) => left[field] === right[field],
  );
}

function rowMenu(row: ProcessRowData, canShowTree: boolean): ReadonlyArray<MenuEntry> {
  const copy: ReadonlyArray<MenuEntry> =
    row.copyValue === "" ? [] : [{ id: "copy", title: row.copyLabel, systemImage: "doc.on.doc" }];
  if (row.pid === 0) return copy;
  return [
    ...(canShowTree
      ? [{ id: "tree", title: "Show process tree", systemImage: "list.bullet.indent" }]
      : []),
    { id: "pid", title: "Copy PID", systemImage: "number" },
    ...copy,
  ];
}

export function ProcessRow(props: {
  readonly row: ProcessRowData;
  readonly onToggle: (key: string) => void;
  readonly onShowTree?: ((row: ProcessRowData) => void) | undefined;
}) {
  const theme = useTheme();
  const { row, onToggle, onShowTree } = props;
  return (
    <ContextMenu
      items={() => rowMenu(row, onShowTree !== undefined)}
      onSelect={(id) => {
        if (id === "tree") onShowTree?.(row);
        else copyText(id === "pid" ? String(row.pid) : row.copyValue);
      }}
    >
      <Pressable
        disabled={row.fold === "none"}
        onPress={() => onToggle(row.key)}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          height: PROCESS_ROW_HEIGHT,
          paddingLeft: row.depth * INDENT,
        }}
        style={{ background: row.highlighted ? theme.subtle : "transparent" }}
      >
        {row.fold === "none" ? null : (
          <Icon
            name={row.fold === "open" ? "chevron.down" : "chevron.right"}
            size={12}
            color={theme.chevron}
          />
        )}
        <View layout={{ flex: 1, gap: 1 }}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text
              fontSize={15}
              color={theme.foreground}
              numberOfLines={1}
              iosRenderer="core-text"
              layout={{ flexShrink: 1 }}
            >
              {row.title}
            </Text>
            {row.badge === "" ? null : (
              <Text fontSize={12} color={theme.muted} numberOfLines={1} iosRenderer="core-text">
                {row.badge}
              </Text>
            )}
          </View>
          {row.detail === "" ? null : (
            <Text fontSize={12} color={theme.muted} numberOfLines={1} iosRenderer="core-text">
              {row.detail}
            </Text>
          )}
        </View>
        <Text
          fontSize={14}
          color={loadColor(theme, row.cpuLevel)}
          numberOfLines={1}
          textAlign="end"
          iosRenderer="core-text"
          layout={CPU_COLUMN}
        >
          {row.cpu}
        </Text>
        <Text
          fontSize={14}
          color={loadColor(theme, row.memoryLevel)}
          numberOfLines={1}
          textAlign="end"
          iosRenderer="core-text"
          layout={MEMORY_COLUMN}
        >
          {row.memory}
        </Text>
      </Pressable>
    </ContextMenu>
  );
}
