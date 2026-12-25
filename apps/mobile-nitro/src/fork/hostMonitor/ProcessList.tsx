import type { ProcessSortBy, ProcessTableItem } from "@t3tools/client-runtime/fork/host-monitor";
import { formatDuration } from "@t3tools/client-runtime/fork/host-monitor";
import {
  isSnapshotStale,
  nextProcessSort,
  type ProcessSort,
  type ReceivedSnapshot,
} from "@t3tools/client-runtime/fork/host-monitor-view";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { List, ListDataSource, type ListRenderers, Text, View } from "nitro-ui-renderer";

import { useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { useListBottomPadding } from "../../ui/bottomInsets.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import {
  CPU_COLUMN,
  MEMORY_COLUMN,
  PROCESS_ROW_HEIGHT,
  ROW_EDGE,
  ProcessRow,
  type ProcessRowData,
  processRowData,
  sameProcessRow,
} from "./ProcessRow.tsx";

type Rows = {
  top: Record<string, never>;
  process: ProcessRowData;
};

interface RowActions {
  readonly top: ReactNode;
  readonly onToggle: (key: string) => void;
  readonly onShowTree?: ((row: ProcessRowData) => void) | undefined;
}

const RowContext = createContext<RowActions>({ top: null, onToggle: () => {} });

function TopRow() {
  return <>{useContext(RowContext).top}</>;
}

function ProcessListRow(props: { readonly row: ProcessRowData }) {
  const { onToggle, onShowTree } = useContext(RowContext);
  return <ProcessRow row={props.row} onToggle={onToggle} onShowTree={onShowTree} />;
}

const renderers: ListRenderers<Rows> = {
  top: () => <TopRow />,
  process: ({ item }) => <ProcessListRow row={item.data} />,
};

/** The scrolling page: `top`, the sortable column titles, then one row per process or group. */
export function ProcessList(props: {
  readonly top?: ReactNode;
  readonly nameLabel: string;
  readonly emptyText: string;
  readonly items: ReadonlyArray<ProcessTableItem>;
  readonly inTree: boolean;
  readonly memoryTotalBytes: number;
  readonly sort: ProcessSort;
  readonly onSort: (sort: ProcessSort) => void;
  readonly onToggle: (key: string) => void;
  readonly onShowTree?: (row: ProcessRowData) => void;
}) {
  const theme = useTheme();
  const insets = useSafeArea("left", "right");
  const bottom = useListBottomPadding(12);
  const [dataSource] = useState(
    () =>
      new ListDataSource<Rows>({
        isContentEqualByType: {
          top: () => true,
          process: (left, right) => sameProcessRow(left.data, right.data),
        },
      }),
  );
  const { items, inTree, memoryTotalBytes } = props;
  // The native List owns its rows outside React.
  useEffect(() => {
    dataSource.replaceData([
      { type: "top", key: "top", data: {} },
      ...items.map((item) => ({
        type: "process" as const,
        key: `process:${item.key}`,
        data: processRowData(item, { inTree, memoryTotalBytes }),
      })),
    ]);
  }, [dataSource, items, inTree, memoryTotalBytes]);

  const top = (
    <View layout={{ paddingLeft: ROW_EDGE, paddingRight: ROW_EDGE }}>
      {props.top}
      <ColumnTitles nameLabel={props.nameLabel} sort={props.sort} onSort={props.onSort} />
      {items.length > 0 ? null : (
        <Text
          fontSize={14}
          color={theme.secondary}
          textAlign="center"
          layout={{ paddingTop: 36, paddingBottom: 36 }}
        >
          {props.emptyText}
        </Text>
      )}
    </View>
  );
  return (
    <RowContext.Provider value={{ top, onToggle: props.onToggle, onShowTree: props.onShowTree }}>
      <List
        dataSource={dataSource}
        renderers={renderers}
        estimatedItemSize={PROCESS_ROW_HEIGHT}
        contentPadding={{
          left: insets.left + 20 - ROW_EDGE,
          right: insets.right + 20 - ROW_EDGE,
          top: 8,
          bottom,
        }}
        layout={{ flex: 1 }}
      />
    </RowContext.Provider>
  );
}

function ColumnTitles(props: {
  readonly nameLabel: string;
  readonly sort: ProcessSort;
  readonly onSort: (sort: ProcessSort) => void;
}) {
  const title = (sortBy: ProcessSortBy, label: string, layout: { width: number } | null) => (
    <ColumnTitle
      label={label}
      direction={props.sort.sortBy === sortBy ? props.sort.sortDir : null}
      layout={layout}
      onPress={() => props.onSort(nextProcessSort(props.sort, sortBy))}
    />
  );
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      {title("name", props.nameLabel, null)}
      {title("cpu", "CPU", CPU_COLUMN)}
      {title("memory", "Memory", MEMORY_COLUMN)}
    </View>
  );
}

function ColumnTitle(props: {
  readonly label: string;
  readonly direction: "asc" | "desc" | null;
  readonly layout: { readonly width: number } | null;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const color = props.direction === null ? theme.secondary : theme.foreground;
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        ...(props.layout ?? { flex: 1 }),
        flexDirection: "row",
        alignItems: "center",
        justifyContent: props.layout === null ? "flex-start" : "flex-end",
        gap: 3,
        height: 40,
      }}
    >
      <Text fontSize={13} color={color} numberOfLines={1}>
        {props.label}
      </Text>
      {props.direction === null ? null : (
        <Icon
          name={props.direction === "asc" ? "arrow.up" : "arrow.down"}
          size={10}
          color={color}
        />
      )}
    </Pressable>
  );
}

/** How old the shown sample is, while paused, after a failed poll, or once it is stale. */
export function LastUpdated(props: {
  readonly shown: ReceivedSnapshot;
  readonly paused: boolean;
  readonly pollFailed: boolean;
}) {
  const theme = useTheme();
  // The clock reads 0 out of view, so the last time stays while the screen slides away.
  const clock = useSecondClock(useIsFocused());
  const [now, setNow] = useState(clock);
  if (clock !== 0 && clock !== now) setNow(clock);
  const { shown } = props;
  if (!props.paused && !isSnapshotStale(shown, props.pollFailed, now)) return null;
  return (
    <Text fontSize={13} color={theme.secondary} layout={{ paddingBottom: 10 }}>
      {`Last updated ${formatDuration(Math.max(0, (now - shown.receivedAt) / 1000))} ago`}
    </Text>
  );
}

export function MonitorMessage(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <View layout={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32 }}>
      <Text fontSize={15} color={theme.secondary} textAlign="center" numberOfLines={0}>
        {props.children}
      </Text>
    </View>
  );
}

export function toggled(keys: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(keys);
  if (!next.delete(key)) next.add(key);
  return next;
}
