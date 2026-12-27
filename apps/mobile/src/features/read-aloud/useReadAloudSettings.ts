import { useAtomValue } from "@effect/atom-react";
import {
  resolveReadAloudSettings,
  selectServerDefaultSpeechSynthesis,
} from "@t3tools/client-runtime/fork/spoken-call-speech";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_READ_ALOUD_SETTINGS } from "@t3tools/contracts/readAloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom } from "../../state/preferences";

/** The saved read-aloud settings, inheriting a server default while untouched. */
export function useReadAloudSettings(boundEnvironmentId?: EnvironmentId | null) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const { environments } = useEnvironments();
  const stored = AsyncResult.isSuccess(preferences)
    ? (preferences.value.readAloud ?? DEFAULT_READ_ALOUD_SETTINGS)
    : DEFAULT_READ_ALOUD_SETTINGS;
  const serverDefault = selectServerDefaultSpeechSynthesis({
    environments: environments.map((environment) => ({
      environmentId: environment.environmentId,
      defaultSpeechSynthesis: environment.serverConfig?.settings.defaultSpeechSynthesis,
      connected: environment.connection?.phase === "connected",
    })),
    boundEnvironmentId,
  });
  return resolveReadAloudSettings({ settings: stored, serverDefault });
}
