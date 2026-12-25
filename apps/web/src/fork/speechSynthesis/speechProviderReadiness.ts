import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { getCloudSpeechKeys, getSpeechSynthesisModels } from "@t3tools/client-runtime/voice-input";
import {
  cloudSpeechSynthesisApiKeyProvider,
  cloudSpeechSynthesisCompanyName,
  cloudSpeechSynthesisSupportsHostAuth,
} from "@t3tools/contracts/fork/cloudSpeechSynthesis";
import {
  READ_ALOUD_LABELS,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisProvider,
} from "@t3tools/contracts/readAloud";
import type { CloudSpeechKeys } from "@t3tools/contracts/speech";
import { useEffect, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";

export type SpeechProviderReadiness =
  | { readonly status: "checking" }
  | { readonly status: "unavailable" | "error"; readonly message: string }
  | { readonly status: "ready"; readonly model: string; readonly catalog?: SpeechSynthesisCatalog };

type ResolvedReadiness = Exclude<SpeechProviderReadiness, { readonly status: "checking" }>;
type ReadyReadiness = Extract<SpeechProviderReadiness, { readonly status: "ready" }>;

export const selectableSpeechModels = (catalog: SpeechSynthesisCatalog) =>
  catalog.models.filter((model) => !model.install || model.install.state === "installed");

export function resolveInstalledLocalSpeechModel(catalog: SpeechSynthesisCatalog): string | null {
  const installed = selectableSpeechModels(catalog);
  return (
    installed.find((model) => model.id === catalog.defaultModel)?.id ??
    installed.find((model) => model.recommended)?.id ??
    installed[0]?.id ??
    null
  );
}

export async function checkSpeechProviderReadiness(input: {
  readonly prepared: PreparedConnection;
  readonly provider: SpeechSynthesisProvider;
  readonly environmentLabel: string;
  readonly supportsSettingsKey?: boolean;
  readonly signal?: AbortSignal;
  readonly getCatalog?: (
    p: PreparedConnection,
    provider: SpeechSynthesisProvider,
    signal?: AbortSignal,
  ) => Promise<SpeechSynthesisCatalog>;
  readonly getKeys?: (p: PreparedConnection, signal?: AbortSignal) => Promise<CloudSpeechKeys>;
}): Promise<ResolvedReadiness> {
  const { prepared, provider, environmentLabel: env, signal } = input;
  const getCatalog =
    input.getCatalog ??
    ((p, next, s) => runEnvironmentSpeech(getSpeechSynthesisModels(p, next), { signal: s }));
  const getKeys =
    input.getKeys ?? ((p, s) => runEnvironmentSpeech(getCloudSpeechKeys(p), { signal: s }));

  if (provider === "local") {
    let catalog: SpeechSynthesisCatalog;
    try {
      catalog = await getCatalog(prepared, "local", signal);
    } catch {
      return { status: "error", message: `Could not check local speech models on ${env}.` };
    }
    if (catalog.error) return { status: "unavailable", message: catalog.error };
    const model = resolveInstalledLocalSpeechModel(catalog);
    return model
      ? { status: "ready", model, catalog }
      : {
          status: "unavailable",
          message: `Download a local speech model on ${env} in Settings → Voice first.`,
        };
  }

  const keyProvider = cloudSpeechSynthesisApiKeyProvider(provider);
  const checkKey = (input.supportsSettingsKey ?? true) && keyProvider !== null;
  const checkHost = cloudSpeechSynthesisSupportsHostAuth(provider);
  const company = cloudSpeechSynthesisCompanyName(provider);
  const [catRes, keyRes] = await Promise.allSettled([
    checkHost ? getCatalog(prepared, provider, signal) : Promise.resolve(null),
    checkKey ? getKeys(prepared, signal) : Promise.resolve(null),
  ]);
  const catalog = catRes.status === "fulfilled" ? catRes.value : null;
  const hostReady = Boolean(catalog && !catalog.error && catalog.hostAuthAvailable);
  const keyReady =
    keyProvider !== null && keyRes.status === "fulfilled" && keyRes.value?.[keyProvider] === true;
  if (hostReady || keyReady) return { status: "ready", model: "", ...(catalog ? { catalog } : {}) };
  if (catRes.status === "rejected" || keyRes.status === "rejected") {
    return {
      status: "error",
      message: `Could not check ${READ_ALOUD_LABELS[provider]} credentials on ${env}.`,
    };
  }
  if (catalog?.error) return { status: "unavailable", message: catalog.error };
  const message =
    checkHost && checkKey
      ? `No ${company} credentials or API key are configured on ${env}. Add an API key in Settings → Voice or configure host credentials.`
      : checkHost
        ? `Configure ${company} credentials on ${env}.`
        : `No ${company} API key is saved on ${env}. Add one in Settings → Voice.`;
  return { status: "unavailable", message };
}

export function useSpeechProviderReadiness(input: {
  readonly prepared: PreparedConnection | null;
  readonly canUse: boolean;
  readonly provider: SpeechSynthesisProvider | null;
  readonly environmentLabel: string;
  readonly supportsSettingsKey?: boolean;
  readonly requestId?: number;
  readonly onReady?: (provider: SpeechSynthesisProvider, result: ReadyReadiness) => void;
}) {
  const {
    prepared,
    canUse,
    provider,
    environmentLabel,
    supportsSettingsKey = true,
    requestId = 0,
  } = input;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    readonly key: string;
    readonly prepared: PreparedConnection;
    readonly readiness: ResolvedReadiness;
  } | null>(null);
  const onReady = useStableCallback((p: SpeechSynthesisProvider, r: ReadyReadiness) =>
    input.onReady?.(p, r),
  );
  const connected = canUse && prepared !== null;
  const key =
    provider && connected
      ? `${prepared.environmentId}:${provider}:${supportsSettingsKey ? 1 : 0}:${requestId}:${attempt}`
      : "";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- verifies speech provider credentials or installed local models against the environment
  useEffect(() => {
    if (!key || !prepared || !provider) return;
    const abort = new AbortController();
    void checkSpeechProviderReadiness({
      prepared,
      provider,
      environmentLabel,
      supportsSettingsKey,
      signal: abort.signal,
    }).then((readiness) => {
      if (abort.signal.aborted) return;
      setState({ key, prepared, readiness });
      if (readiness.status === "ready") onReady(provider, readiness);
    });
    return () => abort.abort();
  }, [key, environmentLabel, onReady, prepared, provider, supportsSettingsKey]);

  const retry = () => setAttempt((value) => value + 1);
  const readiness: SpeechProviderReadiness | null = !provider
    ? null
    : !connected
      ? { status: "unavailable", message: `Connect to ${environmentLabel} to continue.` }
      : state?.key === key && state.prepared === prepared
        ? state.readiness
        : { status: "checking" };
  return { readiness, retry };
}
