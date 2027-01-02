// Background propagation of previously saved telemetry opt-outs to reconnecting editable hosts.
// Pure planning first, then the runner. Background sync only ever lowers editable hosts and
// never writes back to local client settings.

import {
  AuthSettingsWriteScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerConfig,
  ServerSetTelemetryTierInput,
  ServerTelemetryStatus,
} from "@t3tools/contracts/server";
import { isTelemetryTierBelow, type TelemetryTier } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type {
  EnvironmentPresentation,
  SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { type AtomCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";

/** A telemetry choice and when the user made it. A default nobody chose has no time. */
export interface TelemetryChoice {
  readonly tier: TelemetryTier;
  readonly updatedAt?: string | undefined;
}

/** This device's saved choice. `null` while it is unknown: not loaded yet, or unreadable. */
export type LocalTelemetryChoice = TelemetryChoice | null;

/**
 * Why a choice can or cannot reach a host. `locked`: a policy or the environment decides its
 * tier. `read_only`: this session cannot change its settings. `offline`: its level is unknown.
 * `unsupported`: a build from before the three tiers, which ignores a saved choice.
 */
export type TelemetryHostState = "editable" | "locked" | "read_only" | "offline" | "unsupported";

export interface TelemetryHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly state: TelemetryHostState;
  readonly generation?: number | undefined;
  /**
   * The host's saved choice. Its tier and time come from one settings value, so a push that
   * carries only one of them can never pair a new time with an old tier.
   */
  readonly choice?: TelemetryChoice | undefined;
  /** What the host runs at, with any lock or pause. A push can bring it after `choice`. */
  readonly status?: ServerTelemetryStatus | undefined;
}

function describeTelemetryHost(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly generation?: number | undefined;
  readonly writable: boolean;
  readonly serverConfig: Pick<ServerConfig, "environment" | "observability" | "settings"> | null;
}): TelemetryHost {
  const { environmentId, label, generation, serverConfig } = input;
  if (!input.connected || serverConfig === null) return { environmentId, label, state: "offline" };
  const status = serverConfig.observability.telemetry;
  if (status === undefined || serverConfig.environment.capabilities.telemetryTiers !== true) {
    return { environmentId, label, state: "unsupported", generation };
  }
  const { telemetryTier, telemetryTierUpdatedAt } = serverConfig.settings;
  return {
    environmentId,
    label,
    state: status.lockedBy !== undefined ? "locked" : input.writable ? "editable" : "read_only",
    generation,
    choice: { tier: telemetryTier, updatedAt: telemetryTierUpdatedAt },
    status,
  };
}

/** The hosts of a client, from its connections and what each session may change. */
export const telemetryHostsAtom = (input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
}) =>
  Atom.make((get): ReadonlyArray<TelemetryHost> =>
    [...get(input.presentationsAtom)].map(([environmentId, presentation]) => {
      const connection = AsyncResult.getOrElse(
        get(input.connectionStateAtom(environmentId)),
        () => null,
      );
      const session = AsyncResult.getOrElse(get(input.sessionStateAtom(environmentId)), () => null);
      return describeTelemetryHost({
        environmentId,
        label: presentation.entry.target.label,
        connected: presentation.connection.phase === "connected",
        generation: connection?.generation,
        writable: session !== null && sessionGrantsScope(session, AuthSettingsWriteScope),
        serverConfig: presentation.serverConfig,
      });
    }),
  );

/** Writes a tier to a host and answers the tier the host then has saved, or undefined on failure. */
export const telemetryHostWriter =
  (
    registry: AtomRegistry.AtomRegistry,
    command: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: ServerSetTelemetryTierInput },
      ServerTelemetryStatus,
      unknown
    >,
  ) =>
  (environmentId: EnvironmentId, input: ServerSetTelemetryTierInput) =>
    runAtomCommand(registry, command, { environmentId, input }, { reportFailure: false }).then(
      (result) => (AsyncResult.isSuccess(result) ? result.value.configuredTier : undefined),
      () => undefined,
    );

/** A choice the user made, as opposed to a default. */
type TimedTelemetryChoice = Required<TelemetryChoice> & { readonly updatedAt: string };

const madeAt = (choice: TelemetryChoice) => Date.parse(choice.updatedAt ?? "");
const isTimed = (choice: TelemetryChoice): choice is TimedTelemetryChoice =>
  Number.isFinite(madeAt(choice));

/**
 * What a background sync lowers on connected editable hosts. A stricter choice the user made
 * spreads to editable hosts, unless the target has a newer choice. A default nobody chose spreads
 * nothing. Device clocks differ, so a tie goes to the more private tier.
 */
export function planTelemetrySync(
  local: TelemetryChoice,
  hosts: ReadonlyArray<TelemetryHost>,
): ReadonlyArray<{
  readonly host: TelemetryHost;
  readonly choice: TimedTelemetryChoice;
}> {
  const editable = hosts.flatMap((host) =>
    host.state === "editable" && host.choice !== undefined ? [{ host, choice: host.choice }] : [],
  );
  const sources = [local, ...editable.map(({ choice }) => choice)].filter(isTimed);
  const lowerFor = (target: TelemetryChoice): TimedTelemetryChoice | undefined =>
    sources
      .filter(
        (source) =>
          isTelemetryTierBelow(source.tier, target.tier) && !(madeAt(source) < madeAt(target)),
      )
      .reduce<TimedTelemetryChoice | undefined>(
        (strictest, source) =>
          strictest === undefined ||
          isTelemetryTierBelow(source.tier, strictest.tier) ||
          (source.tier === strictest.tier && madeAt(source) > madeAt(strictest))
            ? source
            : strictest,
        undefined,
      );
  return editable.flatMap(({ host, choice }) => {
    const lower = lowerFor(choice);
    return lower === undefined ? [] : [{ host, choice: lower }];
  });
}

export interface TelemetryOptOutSyncPlatform {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly hostsAtom: Atom.Atom<ReadonlyArray<TelemetryHost>>;
  readonly writeHost: (
    environmentId: EnvironmentId,
    input: ServerSetTelemetryTierInput,
  ) => Promise<TelemetryTier | undefined>;
  readonly readLocal: () => LocalTelemetryChoice;
  readonly subscribeLocal: (listener: () => void) => () => void;
}

/**
 * Pushes previously saved opt-outs to writable remote hosts once per connection without writing
 * back to local client settings.
 */
export function createTelemetryOptOutSync(platform: TelemetryOptOutSyncPlatform) {
  const { registry, hostsAtom } = platform;
  const attempts = new Map<
    EnvironmentId,
    { readonly generation: number | undefined; readonly keys: Set<string> }
  >();

  const sync = () => {
    const hosts = registry.get(hostsAtom);
    const connectedByHost = new Map<EnvironmentId, number | undefined>();
    for (const host of hosts) {
      if (host.state !== "offline") {
        connectedByHost.set(host.environmentId, host.generation);
      }
    }
    for (const [environmentId, record] of attempts) {
      if (
        !connectedByHost.has(environmentId) ||
        connectedByHost.get(environmentId) !== record.generation
      ) {
        attempts.delete(environmentId);
      }
    }
    const local = platform.readLocal();
    if (local === null) return;
    for (const { host, choice } of planTelemetrySync(local, hosts)) {
      const key = `${choice.tier}:${choice.updatedAt}`;
      const record = attempts.get(host.environmentId) ?? {
        generation: host.generation,
        keys: new Set<string>(),
      };
      if (record.keys.has(key)) continue;
      record.keys.add(key);
      attempts.set(host.environmentId, record);
      void platform.writeHost(host.environmentId, { ...choice, source: "fleet_sync" });
    }
  };

  return {
    start(): () => void {
      const stops = [
        registry.subscribe(hostsAtom, sync, { immediate: true }),
        platform.subscribeLocal(sync),
      ];
      return () => stops.forEach((stop) => stop());
    },
  };
}
