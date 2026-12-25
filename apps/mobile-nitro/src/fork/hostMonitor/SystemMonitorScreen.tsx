import { SYSTEM_MONITOR_LABEL } from "@t3tools/client-runtime/fork/copy";
import {
  buildProcessTree,
  flattenGroupedProcessList,
  flattenProcessList,
  type ProcessGroupMode,
} from "@t3tools/client-runtime/fork/host-monitor";
import {
  DEFAULT_PROCESS_SORT,
  formatProcessCount,
  HOST_MONITOR_MODES,
  NO_MATCHING_PROCESSES_TEXT,
  PROCESS_FILTER_PLACEHOLDER,
  PROCESS_GROUP_MODES,
  type ReceivedSnapshot,
} from "@t3tools/client-runtime/fork/host-monitor-view";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostMonitorCgroup } from "@t3tools/contracts/fork/hostMonitor";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import type { SystemRoutes } from "../../routes.ts";
import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import { filterGroup, filterMenu, NavigationBar } from "../../ui/NavigationBar.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { HostMonitorVitals } from "./HostMonitorVitals.tsx";
import {
  keepSnapshotForTree,
  monitorMachine,
  pauseMonitor,
  resumeMonitor,
  setMonitorMode,
  useMonitorEnvironment,
  useMonitorSnapshot,
} from "./hostMonitorState.ts";
import { LastUpdated, MonitorMessage, ProcessList, toggled } from "./ProcessList.tsx";
import type { ProcessRowData } from "./ProcessRow.tsx";

const NO_KEYS: ReadonlySet<string> = new Set();
const NO_CGROUPS: ReadonlyArray<HostMonitorCgroup> = [];

/** The web app's System monitor: how busy one machine is, and which processes keep it busy. */
export function SystemMonitorScreen() {
  const { environments, environment } = useMonitorEnvironment();
  const environmentSymbol = useEnvironmentSymbol();
  const environmentId = environment?.environmentId ?? null;
  const title =
    environment === null || environments.length < 2
      ? { text: SYSTEM_MONITOR_LABEL }
      : {
          text: SYSTEM_MONITOR_LABEL,
          subtitle: environment.environmentLabel,
          menu: filterMenu([
            filterGroup(
              "Environment",
              environments.map((entry) => ({
                value: entry.environmentId,
                label: entry.environmentLabel,
                systemImage: environmentSymbol(entry.environmentId),
              })),
              environment.environmentId,
              monitorMachine,
            ),
          ]),
        };
  return <MonitorPage key={environmentId ?? ""} environmentId={environmentId} title={title} />;
}

function MonitorPage(props: {
  readonly environmentId: EnvironmentId | null;
  readonly title: NonNullable<Parameters<typeof NavigationBar>[0]["title"]>;
}) {
  const theme = useTheme();
  const { environmentId } = props;
  const { mode, paused, pollFailed, shown, message } = useMonitorSnapshot(environmentId);
  const [searchQuery, setSearchQuery] = useState("");
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={props.title}
        railCompose
        search={{ placeholder: PROCESS_FILTER_PLACEHOLDER, onChange: setSearchQuery }}
        {...(message !== null || shown === null || environmentId === null
          ? {}
          : {
              actions: {
                items: [
                  {
                    id: "pause",
                    title: paused ? "Resume" : "Pause",
                    systemImage: paused ? "play.fill" : "pause",
                  },
                ],
                onSelect: () =>
                  paused ? resumeMonitor(environmentId) : pauseMonitor(environmentId, shown),
              },
            })}
      />
      {message !== null || shown === null || environmentId === null ? (
        <MonitorMessage>{message ?? ""}</MonitorMessage>
      ) : (
        <Processes
          environmentId={environmentId}
          shown={shown}
          mode={mode}
          paused={paused}
          pollFailed={pollFailed}
          searchQuery={searchQuery}
        />
      )}
    </View>
  );
}

function Processes(props: {
  readonly environmentId: EnvironmentId;
  readonly shown: ReceivedSnapshot;
  readonly mode: (typeof HOST_MONITOR_MODES)[number]["value"];
  readonly paused: boolean;
  readonly pollFailed: boolean;
  readonly searchQuery: string;
}) {
  const navigation = useNavigation<StackNavigationProp<SystemRoutes>>();
  const { environmentId, shown, mode, searchQuery } = props;
  const { snapshot } = shown;
  const [groupBy, setGroupBy] = useState<ProcessGroupMode>("processes");
  const [sort, setSort] = useState(DEFAULT_PROCESS_SORT);
  const [expandedGroupKeys, setExpandedGroupKeys] = useState(NO_KEYS);

  const forest = buildProcessTree(snapshot.processes, mode);
  const grouped =
    groupBy === "processes"
      ? null
      : flattenGroupedProcessList(forest, {
          ...sort,
          groupBy,
          searchQuery,
          expandedGroupKeys,
          cgroups: snapshot.cgroups ?? NO_CGROUPS,
          mode,
        });
  const items = grouped?.items ?? flattenProcessList(forest, { ...sort, searchQuery });

  const showTree = (row: ProcessRowData) => {
    keepSnapshotForTree(environmentId, shown);
    navigation.push("SystemProcessTree", {
      environmentId,
      processKey: row.key,
      program: row.title,
      pid: row.pid,
    });
  };

  return (
    <ProcessList
      top={
        <>
          <LastUpdated shown={shown} paused={props.paused} pollFailed={props.pollFailed} />
          <SegmentedControl
            compact
            options={HOST_MONITOR_MODES}
            selected={mode}
            onSelect={setMonitorMode}
          />
          <HostMonitorVitals snapshot={snapshot} mode={mode} />
          <SegmentedControl
            compact
            options={PROCESS_GROUP_MODES}
            selected={groupBy}
            onSelect={(next) => {
              setGroupBy(next);
              setExpandedGroupKeys(NO_KEYS);
            }}
          />
        </>
      }
      nameLabel={formatProcessCount(groupBy, grouped?.groupCount ?? items.length)}
      emptyText={NO_MATCHING_PROCESSES_TEXT}
      items={items}
      inTree={false}
      memoryTotalBytes={snapshot.memoryTotalBytes}
      sort={sort}
      onSort={setSort}
      onToggle={(key) => setExpandedGroupKeys(toggled(expandedGroupKeys, key))}
      onShowTree={showTree}
    />
  );
}
