import { describeAndroidSelfUpdate } from "@t3tools/client-runtime/fork/android-app-update";
import { useSyncExternalStore } from "react";

import { SettingsRow } from "../../features/settings/components/SettingsRow";
import { SettingsSection } from "../../features/settings/components/SettingsSection";
import { getForkAndroidUpdateController, getForkAndroidUpdateState } from "./forkAndroidUpdate";

function subscribeForkAndroidUpdate(onStoreChange: () => void): () => void {
  return getForkAndroidUpdateController().subscribe(onStoreChange);
}

export function ForkAndroidUpdateSection() {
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
    <SettingsSection title="Updates" footer={presentation.footer}>
      <SettingsRow
        icon="arrow.down.circle"
        label={presentation.title}
        value={presentation.detail}
        disabled={presentation.disabled}
        onPress={presentation.action === "none" ? undefined : handlePress}
      />
    </SettingsSection>
  );
}
