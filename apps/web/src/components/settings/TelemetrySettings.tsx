import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";

import { primaryTelemetryLockAtom } from "~/lib/telemetryFleet";

/**
 * What to say when an environment variable or a managed policy holds this device's own computer
 * at Off, such as "Telemetry is off on this computer. Locked by DO_NOT_TRACK."
 */
export function useTelemetryLockedOffMessage(): string | undefined {
  const gt = useGT();
  const lock = useAtomValue(primaryTelemetryLockAtom);
  if (lock?.status.effectiveTier !== "off") return undefined;
  const note =
    lock.status.lockDetail === undefined
      ? gt`Locked`
      : gt`Locked by ${{ source: lock.status.lockDetail }}`;
  return `${gt`Telemetry is off on this computer.`} ${note}.`;
}
