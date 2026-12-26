import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  checkSpeechProviderReadiness,
  type ResolvedSpeechProviderReadiness,
  type SpeechProviderReadiness,
} from "@t3tools/client-runtime/fork/speech-provider-readiness";
import type { SpeechSynthesisProvider } from "@t3tools/contracts/readAloud";
import { useEffect, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";

export function useSpeechProviderReadiness(input: {
  readonly prepared: PreparedConnection | null;
  readonly canUse: boolean;
  readonly provider: SpeechSynthesisProvider | null;
  readonly environmentLabel: string;
  readonly supportsSettingsKey?: boolean;
  readonly requestId?: number;
  readonly onResolved?: (
    provider: SpeechSynthesisProvider,
    result: ResolvedSpeechProviderReadiness,
  ) => void;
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
    readonly readiness: ResolvedSpeechProviderReadiness;
  } | null>(null);
  const onResolved = useStableCallback(
    (p: SpeechSynthesisProvider, r: ResolvedSpeechProviderReadiness) => input.onResolved?.(p, r),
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
      canUse,
      provider,
      environmentLabel,
      supportsSettingsKey,
      signal: abort.signal,
      run: (effect, signal) => runEnvironmentSpeech(effect, { signal }),
    }).then((readiness) => {
      if (abort.signal.aborted) return;
      setState({ key, prepared, readiness });
      onResolved(provider, readiness);
    });
    return () => abort.abort();
  }, [canUse, key, environmentLabel, onResolved, prepared, provider, supportsSettingsKey]);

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
