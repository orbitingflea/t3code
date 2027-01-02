import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSetTelemetryTierInput, ServerTelemetryStatus } from "@t3tools/contracts/server";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  createTelemetryOptOutSync,
  planTelemetrySync,
  type TelemetryChoice,
  type TelemetryHost,
  type TelemetryHostState,
} from "./telemetryFleet.logic.ts";

const MARCH = "2026-03-01T00:00:00.000Z";
const APRIL = "2026-04-01T00:00:00.000Z";
const MAY = "2026-05-01T00:00:00.000Z";

const host = (
  name: string,
  tier: TelemetryTier,
  options: {
    readonly state?: TelemetryHostState;
    readonly generation?: number;
    readonly updatedAt?: string;
    readonly status?: Partial<ServerTelemetryStatus>;
  } = {},
): TelemetryHost => ({
  environmentId: EnvironmentId.make(name),
  label: name,
  state: options.state ?? "editable",
  generation: options.generation ?? 1,
  choice: { tier, updatedAt: options.updatedAt },
  status: { effectiveTier: tier, configuredTier: tier, ...options.status },
});
const offline: TelemetryHost = {
  environmentId: EnvironmentId.make("laptop"),
  label: "laptop",
  state: "offline",
};
const locked = host("ci", "off", {
  state: "locked",
  status: { lockedBy: "environment", lockDetail: "DO_NOT_TRACK" },
});
const readOnly = host("shared", "full", { state: "read_only" });
const unsupported: TelemetryHost = {
  environmentId: EnvironmentId.make("old"),
  label: "old",
  state: "unsupported",
};

const names = (items: ReadonlyArray<{ readonly host: TelemetryHost }>) =>
  items.map(({ host: item }) => item.label);

describe("planTelemetrySync", () => {
  it("spreads a stricter saved choice to editable hosts without writing back locally", () => {
    const writes = planTelemetrySync({ tier: "full", updatedAt: MARCH }, [
      host("studio", "full", { updatedAt: MARCH }),
      host("mini", "minimal", { updatedAt: APRIL }),
      host("quiet", "off", { updatedAt: MAY }),
      locked,
      readOnly,
      offline,
      unsupported,
    ]);
    expect(writes.map(({ host: target, choice }) => [target.label, choice])).toEqual([
      ["studio", { tier: "off", updatedAt: MAY }],
      ["mini", { tier: "off", updatedAt: MAY }],
    ]);

    const newest = planTelemetrySync({ tier: "full", updatedAt: MARCH }, [
      host("studio", "full", { updatedAt: APRIL }),
      host("old-off", "off", { updatedAt: APRIL }),
      host("new-off", "off", { updatedAt: MAY }),
    ]);
    expect(newest).toEqual([
      {
        host: expect.objectContaining({ label: "studio" }),
        choice: { tier: "off", updatedAt: MAY },
      },
    ]);
  });

  it("never raises, and keeps a host's newer choice", () => {
    const writes = planTelemetrySync({ tier: "off", updatedAt: MARCH }, [
      host("studio", "full", { updatedAt: MAY }),
      host("mini", "full", { updatedAt: MARCH }),
      host("fresh", "minimal"),
    ]);
    expect(names(writes)).toEqual(["mini", "fresh"]);
  });

  it("does not spread a default that nobody chose", () => {
    const writes = planTelemetrySync({ tier: "minimal" }, [
      host("studio", "full", { updatedAt: MAY }),
      host("mini", "off"),
    ]);
    expect(writes).toEqual([]);
  });

  it("does not undo a raise when the settings arrive before the status", () => {
    const raised: TelemetryHost = {
      ...host("a", "full", { updatedAt: MAY }),
      status: { effectiveTier: "off", configuredTier: "off" },
    };
    const writes = planTelemetrySync({ tier: "minimal", updatedAt: APRIL }, [
      raised,
      host("b", "minimal", { updatedAt: APRIL }),
    ]);
    expect(writes).toEqual([]);
  });
});

function syncOf(initial: {
  readonly local: TelemetryChoice | null;
  readonly hosts: TelemetryHost[];
}) {
  const registry = AtomRegistry.make();
  const hostsAtom = Atom.make<ReadonlyArray<TelemetryHost>>(initial.hosts).pipe(Atom.keepAlive);
  let local = initial.local;
  const listeners = new Set<() => void>();
  const writes: Array<readonly [string, ServerSetTelemetryTierInput]> = [];
  const state = {
    saved: (input: ServerSetTelemetryTierInput): TelemetryTier | undefined => input.tier,
  };
  const sync = createTelemetryOptOutSync({
    registry,
    hostsAtom,
    writeHost: async (environmentId, input) => {
      writes.push([environmentId, input]);
      return state.saved(input);
    },
    readLocal: () => local,
    subscribeLocal: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const setHosts = (hosts: ReadonlyArray<TelemetryHost>) => registry.set(hostsAtom, hosts);
  const setLocal = (next: TelemetryChoice | null) => {
    local = next;
    listeners.forEach((listener) => listener());
  };
  const settle = async () => {
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  };
  return { sync, writes, state, setHosts, setLocal, settle };
}

describe("createTelemetryOptOutSync", () => {
  const OFF = { tier: "off", updatedAt: MAY } as const;

  it("tries a refused reduction once per connection, and again when the host returns", async () => {
    const studio = host("studio", "full", { updatedAt: MARCH });
    const { sync, writes, state, setHosts, settle } = syncOf({ local: OFF, hosts: [studio] });
    state.saved = () => undefined;
    const stop = sync.start();
    await settle();
    setHosts([{ ...studio, label: "Studio" }]);
    setHosts([studio, locked]);
    await settle();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual(["studio", { ...OFF, source: "fleet_sync" }]);

    setHosts([{ ...offline, environmentId: studio.environmentId }, locked]);
    setHosts([studio, locked]);
    await settle();
    expect(writes).toHaveLength(2);

    // A socket replacement bumps generation without going offline; retry on the new generation.
    setHosts([{ ...studio, generation: 2 }, locked]);
    await settle();
    expect(writes).toHaveLength(3);
    stop();
  });

  it("waits until local settings hydrate before syncing opt-outs", async () => {
    const studio = host("studio", "full", { updatedAt: MARCH });
    const { sync, writes, setLocal, settle } = syncOf({ local: null, hosts: [studio] });
    const stop = sync.start();
    await settle();
    expect(writes).toEqual([]);

    setLocal(OFF);
    await settle();
    expect(writes).toEqual([["studio", { ...OFF, source: "fleet_sync" }]]);
    stop();
  });
});
