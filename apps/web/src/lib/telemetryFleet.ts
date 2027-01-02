import type { ServerTelemetryStatus } from "@t3tools/contracts/server";
import { CLIENT_LABS_SETTING_KEYS } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  setClientLabsReader,
  setClientTelemetryTier,
  setServerRelayTelemetry,
} from "~/cloud/publicConfig";
import { environmentCatalog } from "~/connection/catalog";
import {
  getClientSettings,
  getClientSettingsHydratedSnapshot,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";

import {
  createTelemetryOptOutSync,
  type LocalTelemetryChoice,
  type TelemetryHost,
  telemetryHostsAtom,
  telemetryHostWriter,
} from "./telemetryFleet.logic";

/** This browser's saved choice. `null` until the settings load, and while they cannot be read. */
function readLocalTelemetryChoice(): LocalTelemetryChoice {
  if (!getClientSettingsHydratedSnapshot()) return null;
  const { telemetryTier, telemetryTierUpdatedAt } = getClientSettings();
  return { tier: telemetryTier, updatedAt: telemetryTierUpdatedAt };
}

function subscribeLocalTelemetryChoice(listener: () => void): () => void {
  const stops = [subscribeClientSettings(listener), subscribeClientSettingsHydration(listener)];
  return () => stops.forEach((stop) => stop());
}

setClientLabsReader(() => {
  const settings = getClientSettings();
  return CLIENT_LABS_SETTING_KEYS.filter((key) => settings[key]);
});

type PrimaryTelemetryLock = TelemetryHost & { readonly status: ServerTelemetryStatus };

const hostsAtom = telemetryHostsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});

/**
 * The lock of this device's own computer: the desktop app's server, or the server this page was
 * opened from. Undefined until that computer reports a status. While it is offline the last
 * lock it reported stays: a disconnect must not let this device send what the lock held back.
 */
const primaryLockStateAtom = Atom.make((get): PrimaryTelemetryLock | null | undefined => {
  const primary = get(primaryEnvironmentIdAtom);
  const host = get(hostsAtom).find((candidate) => candidate.environmentId === primary);
  if (host?.status === undefined) {
    return Option.getOrUndefined(get.self<PrimaryTelemetryLock | null | undefined>());
  }
  return host.status.lockedBy === undefined ? null : { ...host, status: host.status };
}).pipe(Atom.withLabel("web-primary-telemetry-lock-state"));

/**
 * This device's own computer, when an environment variable or a managed policy locks its level.
 * The lock is that computer's, so it is never saved as this device's choice and never spreads to
 * other computers.
 */
export const primaryTelemetryLockAtom = Atom.make(
  (get): PrimaryTelemetryLock | null => get(primaryLockStateAtom) ?? null,
).pipe(Atom.withLabel("web-primary-telemetry-lock"));

const telemetrySyncAtoms = new WeakMap<AtomRegistry.AtomRegistry, Atom.Atom<void>>();

function telemetrySyncAtomFor(registry: AtomRegistry.AtomRegistry): Atom.Atom<void> {
  let atom = telemetrySyncAtoms.get(registry);
  if (atom === undefined) {
    atom = Atom.make((get) => {
      get.addFinalizer(
        createTelemetryOptOutSync({
          registry,
          hostsAtom,
          writeHost: telemetryHostWriter(registry, serverEnvironment.setTelemetryTier),
          readLocal: readLocalTelemetryChoice,
          subscribeLocal: subscribeLocalTelemetryChoice,
        }).start(),
      );
    });
    telemetrySyncAtoms.set(registry, atom);
  }
  return atom;
}

export function startTelemetry(registry: AtomRegistry.AtomRegistry = appAtomRegistry): () => void {
  setServerRelayTelemetry(false);
  setClientTelemetryTier("off");
  return registry.mount(telemetrySyncAtomFor(registry));
}
