import {
  formatRemoteOpenSshTarget,
  type ParsedRemoteOpenSshTarget,
  parseRemoteOpenSshTarget,
} from "@t3tools/contracts/fork/remoteOpenSshTarget";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import type { SettingsSearchItem } from "~/components/settings/settingsSearch";
import {
  readLocalStorageValue,
  subscribeLocalStorageKey,
  useLocalStorage,
} from "~/hooks/useLocalStorage";

import { REMOTE_OPEN_SSH_COPY } from "../forkCopy";

/** Per-environment SSH host or alias overrides saved only in this browser. */
export const REMOTE_OPEN_SSH_OVERRIDES_STORAGE_KEY = "t3code:fork:remote-open-ssh-overrides";

const RemoteOpenSshOverridesSchema = Schema.Record(Schema.String, Schema.String);
const EMPTY_OVERRIDES: Readonly<Record<string, string>> = {};

function readRemoteOpenSshOverrides(): Readonly<Record<string, string>> {
  return readLocalStorageValue(
    REMOTE_OPEN_SSH_OVERRIDES_STORAGE_KEY,
    EMPTY_OVERRIDES,
    RemoteOpenSshOverridesSchema,
  );
}

const remoteOpenSshOverridesAtom = Atom.make((get): Readonly<Record<string, string>> => {
  const unsubscribe = subscribeLocalStorageKey(REMOTE_OPEN_SSH_OVERRIDES_STORAGE_KEY, () => {
    get.setSelf(readRemoteOpenSshOverrides());
  });
  get.addFinalizer(unsubscribe);
  return readRemoteOpenSshOverrides();
}).pipe(Atom.withLabel("fork:remote-open-ssh-overrides"));

export const remoteOpenSshOverrideAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string | null => {
    const raw = get(remoteOpenSshOverridesAtom)[environmentId];
    if (raw === undefined) return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }).pipe(Atom.withLabel(`fork:remote-open-ssh-override:${environmentId}`)),
);

export function resolveBrowserSshOverrideHost(
  rawOverride: string | null | undefined,
): ({ readonly kind: "ssh-alias" } & ParsedRemoteOpenSshTarget) | null {
  if (rawOverride === undefined || rawOverride === null) return null;
  const parsed = parseRemoteOpenSshTarget(rawOverride);
  if (parsed._tag !== "ok") return null;
  return {
    kind: "ssh-alias",
    ...parsed.target,
  };
}

function withoutEnvironmentOverride(
  overrides: Readonly<Record<string, string>>,
  environmentId: EnvironmentId,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (key !== environmentId) {
      next[key] = value;
    }
  }
  return next;
}

export function useRemoteOpenSshOverride(
  environmentId: EnvironmentId,
): readonly [value: string | null, setValue: (next: string) => void] {
  const [overrides, setOverrides] = useLocalStorage(
    REMOTE_OPEN_SSH_OVERRIDES_STORAGE_KEY,
    EMPTY_OVERRIDES,
    RemoteOpenSshOverridesSchema,
  );
  const raw = overrides[environmentId];
  const current = raw !== undefined && raw.trim().length > 0 ? raw.trim() : null;

  const setValue = (next: string) => {
    const parsed = parseRemoteOpenSshTarget(next);
    if (parsed._tag === "invalid") return;
    setOverrides((prev) => {
      if (parsed._tag === "empty") {
        if (!(environmentId in prev)) return prev;
        return withoutEnvironmentOverride(prev, environmentId);
      }
      const normalized = formatRemoteOpenSshTarget(parsed.target);
      if (prev[environmentId] === normalized) return prev;
      return { ...prev, [environmentId]: normalized };
    });
  };

  return [current, setValue] as const;
}

export const REMOTE_OPEN_SSH_SEARCH_ITEMS = [
  {
    id: "remote-open-ssh",
    title: REMOTE_OPEN_SSH_COPY.title,
    to: "/settings/general",
    searchTerms: [REMOTE_OPEN_SSH_COPY.searchTerms],
  },
  {
    id: "remote-open-ssh-keys",
    title: "SSH public keys",
    to: "/settings/general",
    searchTerms: ["ssh public key keys authorized_keys github remote editor"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
