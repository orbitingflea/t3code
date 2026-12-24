import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import { useLocalStorage, writeLocalStorageValue } from "~/hooks/useLocalStorage";

/** Per-environment flag indicating this browser/device confirmed its SSH key is on the server. */
export const REMOTE_OPEN_SSH_DEVICE_CONFIRMED_KEY = "t3code:fork:remote-open-ssh-device-confirmed";

/** Per-environment desktop vs VSCode Web choice saved only on this browser/device. */
export const REMOTE_OPEN_SSH_PREFERENCE_KEY = "t3code:fork:remote-open-ssh-preference";

/** Per-environment flag indicating this browser/device has already seen the first-launch hint. */
export const REMOTE_OPEN_SSH_LAUNCH_HINT_SEEN_KEY = "t3code:fork:remote-open-ssh-launch-hint-seen";

export type RemoteEditorModePreference = "desktop" | "vscode-web";

const BooleanByEnvironmentSchema = Schema.Record(Schema.String, Schema.Boolean);
const PreferenceByEnvironmentSchema = Schema.Record(
  Schema.String,
  Schema.Literals(["desktop", "vscode-web"]),
);

const EMPTY_BOOL_MAP: Readonly<Record<string, boolean>> = {};
const EMPTY_PREF_MAP: Readonly<Record<string, RemoteEditorModePreference>> = {};

function withoutKey<T>(map: Readonly<Record<string, T>>, key: string): Record<string, T> {
  const next: Record<string, T> = {};
  for (const [entryKey, value] of Object.entries(map)) {
    if (entryKey !== key) {
      next[entryKey] = value;
    }
  }
  return next;
}

export function setDeviceKeyConfirmedStorage(
  environmentId: EnvironmentId,
  confirmed: boolean,
): void {
  writeLocalStorageValue(
    REMOTE_OPEN_SSH_DEVICE_CONFIRMED_KEY,
    (prev) => {
      if (!confirmed) {
        return environmentId in prev ? withoutKey(prev, environmentId) : prev;
      }
      if (prev[environmentId] === true) return prev;
      return { ...prev, [environmentId]: true };
    },
    EMPTY_BOOL_MAP,
    BooleanByEnvironmentSchema,
  );
}

export function useDeviceKeyConfirmed(
  environmentId: EnvironmentId,
): readonly [confirmed: boolean, setConfirmed: (confirmed: boolean) => void] {
  const [map, setMap] = useLocalStorage(
    REMOTE_OPEN_SSH_DEVICE_CONFIRMED_KEY,
    EMPTY_BOOL_MAP,
    BooleanByEnvironmentSchema,
  );
  const confirmed = map[environmentId] === true;
  const setConfirmed = (next: boolean) => {
    setMap((prev) => {
      if (!next) {
        return environmentId in prev ? withoutKey(prev, environmentId) : prev;
      }
      if (prev[environmentId] === true) return prev;
      return { ...prev, [environmentId]: true };
    });
  };
  return [confirmed, setConfirmed] as const;
}

export function useRemoteEditorModePreference(
  environmentId: EnvironmentId,
): readonly [
  preference: RemoteEditorModePreference | null,
  setPreference: (preference: RemoteEditorModePreference | null) => void,
] {
  const [map, setMap] = useLocalStorage(
    REMOTE_OPEN_SSH_PREFERENCE_KEY,
    EMPTY_PREF_MAP,
    PreferenceByEnvironmentSchema,
  );
  const preference = map[environmentId] ?? null;
  const setPreference = (next: RemoteEditorModePreference | null) => {
    setMap((prev) => {
      if (next === null) {
        return environmentId in prev ? withoutKey(prev, environmentId) : prev;
      }
      if (prev[environmentId] === next) return prev;
      return { ...prev, [environmentId]: next };
    });
  };
  return [preference, setPreference] as const;
}

/**
 * Marks the first-launch hint as seen for this environment on this browser.
 * Returns true only on the first call when the hint has not yet been seen.
 */
export function claimRemoteSshLaunchHint(environmentId: EnvironmentId): boolean {
  let claimed = false;
  writeLocalStorageValue(
    REMOTE_OPEN_SSH_LAUNCH_HINT_SEEN_KEY,
    (prev) => {
      if (prev[environmentId] === true) {
        return prev;
      }
      claimed = true;
      return { ...prev, [environmentId]: true };
    },
    EMPTY_BOOL_MAP,
    BooleanByEnvironmentSchema,
  );
  return claimed;
}
