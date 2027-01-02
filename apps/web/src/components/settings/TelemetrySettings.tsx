import { useAtomValue } from "@effect/atom-react";
import type { TelemetryHost } from "~/lib/telemetryFleet.logic";
import { useGT } from "gt-react";

import { primaryTelemetryLockAtom } from "~/lib/telemetryFleet";

/** Why a host keeps its level, in a few words. */
function useHostNote() {
  const gt = useGT();
  return (host: TelemetryHost): string | null => {
    switch (host.state) {
      case "locked":
        return host.status?.lockDetail === undefined
          ? gt`Locked`
          : gt`Locked by ${{ source: host.status.lockDetail }}`;
      case "read_only":
        return gt`Read-only`;
      case "offline":
        return gt`Offline`;
      case "unsupported":
        return gt`Older version`;
      case "editable":
        return host.status?.paused ? gt`Paused until its login shell answers` : null;
    }
  };
}

/**
 * What to say when an environment variable or a managed policy holds this device's own computer
 * at Off, such as "Telemetry is off on this computer. Locked by DO_NOT_TRACK."
 */
export function useTelemetryLockedOffMessage(): string | undefined {
  const gt = useGT();
  const note = useHostNote();
  const lock = useAtomValue(primaryTelemetryLockAtom);
  return lock?.status.effectiveTier === "off"
    ? `${gt`Telemetry is off on this computer.`} ${note(lock)}.`
    : undefined;
}
