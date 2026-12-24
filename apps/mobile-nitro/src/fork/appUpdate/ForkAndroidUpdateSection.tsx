import { describeAndroidSelfUpdate } from "@t3tools/client-runtime/fork/android-app-update";
import { useSyncExternalStore } from "react";

import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { getForkAndroidUpdateController, getForkAndroidUpdateState } from "./forkAndroidUpdate.ts";

function subscribeForkAndroidUpdate(onStoreChange: () => void): () => void {
  return getForkAndroidUpdateController().subscribe(onStoreChange);
}

export function ForkAndroidUpdateSection() {
  const theme = useTheme();
  const state = useSyncExternalStore(subscribeForkAndroidUpdate, getForkAndroidUpdateState);
  const presentation = describeAndroidSelfUpdate(state);
  if (!presentation.visible) return null;

  const controller = getForkAndroidUpdateController();
  const handlePress = () => {
    if (presentation.action === "check") {
      void controller.checkForUpdates("manual");
    } else if (presentation.action === "install") {
      void controller.installUpdate();
    }
  };

  return (
    <GroupedSection
      title="Updates"
      {...(presentation.footer ? { footer: presentation.footer } : {})}
    >
      <GroupedRow
        icon="arrow.down.circle"
        title={presentation.title}
        {...(presentation.detail ? { detail: presentation.detail } : {})}
        tint={theme.primary}
        disabled={presentation.disabled}
        {...(presentation.action === "none" ? {} : { onPress: handlePress })}
      />
    </GroupedSection>
  );
}
