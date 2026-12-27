import { useAtomValue } from "@effect/atom-react";
import {
  resolveReadAloudSettings,
  resolveSpokenCallSpeechSettings,
  selectServerDefaultSpeechSynthesis,
  type SpokenCallSpeechSettings,
} from "@t3tools/client-runtime/fork/spoken-call-speech";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerDefaultSpeechSynthesis } from "@t3tools/contracts/fork/defaultSpeechSynthesis";
import type { ReadAloudSettings } from "@t3tools/contracts/readAloud";

import { useClientSettings } from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";

export function readServerDefaultSpeechSynthesis(
  environmentId: EnvironmentId,
): ServerDefaultSpeechSynthesis | null {
  return (
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId))
      ?.defaultSpeechSynthesis ?? null
  );
}

export function useServerDefaultSpeechSynthesis(
  environmentId: EnvironmentId,
): ServerDefaultSpeechSynthesis | null {
  return (
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.defaultSpeechSynthesis ?? null
  );
}

export function useEffectiveReadAloudSettings(
  boundEnvironmentId?: EnvironmentId | null,
): ReadAloudSettings {
  const stored = useClientSettings((value) => value.readAloud);
  const { environments } = useEnvironments();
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

export function useEffectiveSpokenCallSpeechSettings(
  boundEnvironmentId?: EnvironmentId | null,
): SpokenCallSpeechSettings {
  const stored = useClientSettings((value) => value.readAloud);
  const { environments } = useEnvironments();
  const serverDefault = selectServerDefaultSpeechSynthesis({
    environments: environments.map((environment) => ({
      environmentId: environment.environmentId,
      defaultSpeechSynthesis: environment.serverConfig?.settings.defaultSpeechSynthesis,
      connected: environment.connection?.phase === "connected",
    })),
    boundEnvironmentId,
  });
  return serverDefault
    ? resolveSpokenCallSpeechSettings({
        settings: stored,
        boundEnvironmentId: serverDefault.environmentId,
        serverDefault: serverDefault.config,
      })
    : { ...stored, provider: stored.provider === "off" ? "system" : stored.provider };
}
