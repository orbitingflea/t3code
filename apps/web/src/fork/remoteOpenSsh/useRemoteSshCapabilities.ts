import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useSyncExternalStore } from "react";

import { readPreparedConnection } from "~/state/session";
import {
  fetchBuiltinProxyStatus,
  fetchSshIdentities,
  resolveWebVscodeBaseUrl,
  type BuiltinProxyStatus,
  type SshIdentityEntry,
} from "./sshIdentityClient";

export interface RemoteSshCapabilities {
  readonly loaded: boolean;
  readonly identitiesSupported: boolean | null;
  readonly ownerEmail: string | null;
  readonly webEditorUrl: string | null;
  readonly builtinProxy: BuiltinProxyStatus | null;
  readonly webVscodeUrl: string | null;
  readonly entries: ReadonlyArray<SshIdentityEntry>;
  readonly loadError: string | null;
}

const INITIAL_CAPABILITIES: RemoteSshCapabilities = {
  loaded: false,
  identitiesSupported: null,
  ownerEmail: null,
  webEditorUrl: null,
  builtinProxy: null,
  webVscodeUrl: null,
  entries: [],
  loadError: null,
};

const capabilitiesByEnv = new Map<EnvironmentId, RemoteSshCapabilities>();
const inflightProbes = new Map<EnvironmentId, Promise<RemoteSshCapabilities>>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function readCachedCapabilities(environmentId: EnvironmentId): RemoteSshCapabilities {
  return capabilitiesByEnv.get(environmentId) ?? INITIAL_CAPABILITIES;
}

function setCachedCapabilities(
  environmentId: EnvironmentId,
  next: RemoteSshCapabilities,
): RemoteSshCapabilities {
  capabilitiesByEnv.set(environmentId, next);
  notifyListeners();
  return next;
}

function subscribeCapabilities(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function computeCapabilities(
  environmentId: EnvironmentId,
  identitiesResult: Awaited<ReturnType<typeof fetchSshIdentities>>,
  builtinProxy: BuiltinProxyStatus | null,
  previous: RemoteSshCapabilities,
): RemoteSshCapabilities {
  const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl ?? null;
  if (identitiesResult.status === "ok") {
    const webVscodeUrl = resolveWebVscodeBaseUrl({
      webEditorUrl: identitiesResult.data.webEditorUrl,
      builtinProxy,
      httpBaseUrl,
    });
    return {
      loaded: true,
      identitiesSupported: true,
      ownerEmail: identitiesResult.data.ownerEmail,
      webEditorUrl: identitiesResult.data.webEditorUrl,
      builtinProxy,
      webVscodeUrl,
      entries: identitiesResult.data.entries,
      loadError: null,
    };
  }
  if (identitiesResult.status === "unsupported") {
    const webVscodeUrl = resolveWebVscodeBaseUrl({
      webEditorUrl: null,
      builtinProxy,
      httpBaseUrl,
    });
    return {
      loaded: true,
      identitiesSupported: false,
      ownerEmail: null,
      webEditorUrl: null,
      builtinProxy,
      webVscodeUrl,
      entries: [],
      loadError: null,
    };
  }
  const webVscodeUrl = resolveWebVscodeBaseUrl({
    webEditorUrl: previous.webEditorUrl,
    builtinProxy: builtinProxy ?? previous.builtinProxy,
    httpBaseUrl,
  });
  return {
    ...previous,
    loaded: true,
    builtinProxy: builtinProxy ?? previous.builtinProxy,
    webVscodeUrl,
    loadError: identitiesResult.message,
  };
}

export function refreshRemoteSshCapabilities(
  environmentId: EnvironmentId,
): Promise<RemoteSshCapabilities> {
  const existing = inflightProbes.get(environmentId);
  if (existing !== undefined) return existing;

  const task = Promise.all([
    fetchSshIdentities(environmentId),
    fetchBuiltinProxyStatus(environmentId),
  ]).then(([identitiesResult, builtinProxy]) => {
    inflightProbes.delete(environmentId);
    const previous = readCachedCapabilities(environmentId);
    return setCachedCapabilities(
      environmentId,
      computeCapabilities(environmentId, identitiesResult, builtinProxy, previous),
    );
  });

  inflightProbes.set(environmentId, task);
  return task;
}

export function ensureRemoteSshCapabilities(
  environmentId: EnvironmentId,
): Promise<RemoteSshCapabilities> {
  const cached = readCachedCapabilities(environmentId);
  if (cached.loaded && cached.loadError === null) {
    return Promise.resolve(cached);
  }
  return refreshRemoteSshCapabilities(environmentId);
}

export function applyRemoteSshEntries(
  environmentId: EnvironmentId,
  updater: (entries: ReadonlyArray<SshIdentityEntry>) => ReadonlyArray<SshIdentityEntry>,
): ReadonlyArray<SshIdentityEntry> {
  const previous = readCachedCapabilities(environmentId);
  const nextEntries = updater(previous.entries);
  setCachedCapabilities(environmentId, {
    ...previous,
    loaded: true,
    identitiesSupported: true,
    entries: nextEntries,
    loadError: null,
  });
  return nextEntries;
}

export function useRemoteSshCapabilities(
  environmentId: EnvironmentId,
  enabled: boolean,
): RemoteSshCapabilities {
  const capabilities = useSyncExternalStore(
    subscribeCapabilities,
    () => readCachedCapabilities(environmentId),
    () => INITIAL_CAPABILITIES,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes server SSH identity and built-in VSCode Web availability once when remote mode is active
  useEffect(() => {
    if (!enabled) return;
    if (readCachedCapabilities(environmentId).loaded) return;
    void refreshRemoteSshCapabilities(environmentId);
  }, [enabled, environmentId]);

  return capabilities;
}

export function resetRemoteSshCapabilitiesCache(): void {
  capabilitiesByEnv.clear();
  inflightProbes.clear();
  notifyListeners();
}
