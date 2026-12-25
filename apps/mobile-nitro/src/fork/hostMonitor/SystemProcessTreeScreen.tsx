import {
  buildProcessTree,
  flattenFocusedProcessTree,
} from "@t3tools/client-runtime/fork/host-monitor";
import {
  DEFAULT_PROCESS_SORT,
  PROCESS_ENDED_TEXT,
  PROCESS_TREE_TITLE,
} from "@t3tools/client-runtime/fork/host-monitor-view";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import type { SystemRoutes } from "../../routes.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { snapshotForTree, useMonitorSnapshot } from "./hostMonitorState.ts";
import { LastUpdated, MonitorMessage, ProcessList, toggled } from "./ProcessList.tsx";

/** One process with its ancestors and descendants, opened from the monitor's row menu. */
export function SystemProcessTreeScreen() {
  const theme = useTheme();
  const params = useRoute().params as SystemRoutes["SystemProcessTree"];
  const [initial] = useState(() => snapshotForTree(params.environmentId));
  const { mode, paused, pollFailed, shown, message } = useMonitorSnapshot(
    params.environmentId,
    initial,
  );
  const [sort, setSort] = useState(DEFAULT_PROCESS_SORT);
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const tree =
    shown === null
      ? null
      : flattenFocusedProcessTree(buildProcessTree(shown.snapshot.processes, mode), {
          ...sort,
          targetKey: params.processKey,
          collapsedKeys,
        });
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: PROCESS_TREE_TITLE, subtitle: `${params.program} (PID ${params.pid})` }}
      />
      {message !== null || shown === null || tree === null ? (
        <MonitorMessage>{message ?? ""}</MonitorMessage>
      ) : (
        <ProcessList
          top={<LastUpdated shown={shown} paused={paused} pollFailed={pollFailed} />}
          nameLabel={`${tree.totalCount} in lineage`}
          emptyText={PROCESS_ENDED_TEXT}
          items={tree.rows}
          inTree
          memoryTotalBytes={shown.snapshot.memoryTotalBytes}
          sort={sort}
          onSort={setSort}
          onToggle={(key) => setCollapsedKeys(toggled(collapsedKeys, key))}
        />
      )}
    </View>
  );
}
