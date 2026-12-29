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
import type { PreparedConnection } from "../connection/model.ts";
import type { RunEnvironmentSpeech } from "../readAloud.ts";
import { getCloudSpeechKeys, getSpeechSynthesisModels } from "../voice-input/index.ts";

export type SpeechProviderReadiness =
  | { readonly status: "checking" }
  | {
      readonly status: "unavailable" | "error";
      readonly message: string;
      readonly policyBlocked?: boolean;
    }
  | { readonly status: "ready"; readonly model: string; readonly catalog?: SpeechSynthesisCatalog };

export type ResolvedSpeechProviderReadiness = Exclude<
  SpeechProviderReadiness,
  { readonly status: "checking" }
>;

type SpeechReadinessIO = {
  readonly run?: RunEnvironmentSpeech;
  readonly getCatalog?: (
    p: PreparedConnection,
    provider: SpeechSynthesisProvider,
    signal?: AbortSignal,
  ) => Promise<SpeechSynthesisCatalog>;
  readonly getKeys?: (p: PreparedConnection, signal?: AbortSignal) => Promise<CloudSpeechKeys>;
};

export const selectableSpeechModels = (catalog: SpeechSynthesisCatalog) =>
  catalog.models.filter((model) => !model.install || model.install.state === "installed");

export const speechProviderApiKey = (provider: string) =>
  provider === "off" || provider === "system" || provider === "local"
    ? null
    : cloudSpeechSynthesisApiKeyProvider(provider as Exclude<SpeechSynthesisProvider, "local">);

export const canConfigureSpeechProvider = (
  readiness: ResolvedSpeechProviderReadiness,
  provider: SpeechSynthesisProvider,
  connected: boolean,
  canManage: boolean,
) =>
  readiness.status === "unavailable" &&
  !readiness.policyBlocked &&
  connected &&
  canManage &&
  (provider === "local" || cloudSpeechSynthesisApiKeyProvider(provider) !== null);

export function resolveInstalledLocalSpeechModel(catalog: SpeechSynthesisCatalog): string | null {
  const installed = selectableSpeechModels(catalog);
  return (
    installed.find((model) => model.id === catalog.defaultModel)?.id ??
    installed.find((model) => model.recommended)?.id ??
    installed[0]?.id ??
    null
  );
}

/** Verifies whether an environment can serve `provider` before switching speech engines. */
export async function checkSpeechProviderReadiness(
  input: {
    readonly prepared: PreparedConnection | null;
    readonly canUse?: boolean;
    readonly provider: SpeechSynthesisProvider;
    readonly environmentLabel: string;
    readonly supportsSettingsKey?: boolean;
    readonly signal?: AbortSignal;
  } & SpeechReadinessIO,
): Promise<ResolvedSpeechProviderReadiness> {
  const { prepared, canUse = true, provider, environmentLabel: env, signal, run } = input;
  if (!canUse || prepared === null) {
    return { status: "unavailable", message: `Connect to ${env} to continue.` };
  }
  const getCatalog =
    input.getCatalog ??
    ((p: PreparedConnection, next: SpeechSynthesisProvider, s?: AbortSignal) => {
      if (!run) throw new Error("Missing speech runner.");
      return run(getSpeechSynthesisModels(p, next), s);
    });
  const getKeys =
    input.getKeys ??
    ((p: PreparedConnection, s?: AbortSignal) => {
      if (!run) throw new Error("Missing speech runner.");
      return run(getCloudSpeechKeys(p), s);
    });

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
  if (catalog?.error && catalog.errorReason === "policy-blocked") {
    return { status: "unavailable", message: catalog.error, policyBlocked: true };
  }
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

/** Verifies whether at least one connected environment can serve `provider`. */
export async function checkAnySpeechProviderReadiness(
  input: {
    readonly connections: ReadonlyArray<PreparedConnection>;
    readonly provider: SpeechSynthesisProvider;
    readonly supportsSettingsKey?: boolean;
    readonly signal?: AbortSignal;
  } & SpeechReadinessIO,
): Promise<ResolvedSpeechProviderReadiness> {
  if (input.connections.length === 0) {
    return { status: "unavailable", message: "Connect to an environment to continue." };
  }
  const results = await Promise.all(
    input.connections.map((prepared) =>
      checkSpeechProviderReadiness({ ...input, prepared, environmentLabel: prepared.label }),
    ),
  );
  const [first] = results;
  return (
    results.find((result) => result.status === "ready") ??
    results.find((result) => result.status === "error") ??
    first ?? { status: "unavailable", message: "Connect to an environment to continue." }
  );
}
