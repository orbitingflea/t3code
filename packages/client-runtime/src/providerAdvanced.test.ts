import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettingsFullWire,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  idleCompactionChoicePatch,
  idleCompactionOptions,
  idleCompactionShortLabel,
  idleCompactionTargets,
} from "./providerAdvanced.ts";
import type { ProvidersEnvironment } from "./providersMatrix.ts";

const decodeWireSettings = Schema.decodeUnknownSync(ServerSettingsFullWire);

function makeEnvironment(
  id: string,
  settings: Partial<ServerSettings>,
  managedPaths: ReadonlyArray<string> = [],
): ProvidersEnvironment {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    canManage: true,
    canWriteSettings: true,
    config: {
      settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
      ...(managedPaths.length > 0
        ? {
            managedPolicy: {
              organization: "Acme",
              lockedSettings: managedPaths,
            },
          }
        : {}),
    },
  } as unknown as ProvidersEnvironment;
}

describe("idleCompaction mobile choices", () => {
  it("exposes all four choices including Compact when idle", () => {
    const modern = makeEnvironment("env-a", {
      idleCompaction: "beforeCacheExpires",
      compactWhenIdle: true,
    });
    const other = makeEnvironment("env-b", {
      idleCompaction: "beforeCacheExpires",
      compactWhenIdle: false,
    });

    expect(idleCompactionOptions([modern, other])).toEqual([
      "onReturn",
      "beforeCacheExpires",
      "whenIdle",
      "off",
    ]);
    expect(idleCompactionTargets([modern, other]).map((target) => target.value)).toEqual([
      "whenIdle",
      "beforeCacheExpires",
    ]);
    expect(idleCompactionShortLabel("whenIdle")).toBe("Compact when idle");
    expect(idleCompactionShortLabel("beforeCacheExpires")).toBe("Before cache expires");
  });

  it("hides Compact when idle and omits compactWhenIdle on servers without compactWhenIdle", () => {
    const upstream = makeEnvironment(
      "env-upstream",
      decodeWireSettings({ idleCompaction: "beforeCacheExpires" }),
    );
    const fork = makeEnvironment(
      "env-fork",
      decodeWireSettings({ idleCompaction: "beforeCacheExpires", compactWhenIdle: true }),
    );

    expect(idleCompactionOptions([upstream])).toEqual(["onReturn", "beforeCacheExpires", "off"]);
    expect(idleCompactionOptions([fork, upstream])).toEqual([
      "onReturn",
      "beforeCacheExpires",
      "off",
    ]);
    expect(idleCompactionChoicePatch(upstream.config!.settings, "beforeCacheExpires")).toEqual({
      idleCompaction: "beforeCacheExpires",
    });
    expect(idleCompactionChoicePatch(upstream.config!.settings, "off")).toEqual({
      idleCompaction: "off",
    });
    expect(idleCompactionChoicePatch(fork.config!.settings, "beforeCacheExpires")).toEqual({
      idleCompaction: "beforeCacheExpires",
      compactWhenIdle: false,
    });
  });

  it("locks targets when managedPolicy locks compactWhenIdle", () => {
    const locked = makeEnvironment(
      "env-locked",
      { idleCompaction: "beforeCacheExpires", compactWhenIdle: true },
      ["compactWhenIdle"],
    );
    const [target] = idleCompactionTargets([locked]);
    expect(target).toBeDefined();
    expect(target!.blocked).not.toBeNull();
  });

  it("builds modern and legacy patches that toggle compactWhenIdle", () => {
    const modern: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      idleCompaction: "onReturn",
      compactWhenIdle: false,
    };
    expect(idleCompactionChoicePatch(modern, "whenIdle")).toEqual({
      idleCompaction: "beforeCacheExpires",
      compactWhenIdle: true,
    });
    expect(idleCompactionChoicePatch(modern, "beforeCacheExpires")).toEqual({
      idleCompaction: "beforeCacheExpires",
      compactWhenIdle: false,
    });
    expect(idleCompactionChoicePatch(modern, "off")).toEqual({
      idleCompaction: "off",
      compactWhenIdle: false,
    });

    const legacy: ServerSettings = decodeWireSettings({
      compactIdleThreads: true,
    });
    expect(idleCompactionOptions([makeEnvironment("legacy", legacy)])).toEqual([
      "onReturn",
      "beforeCacheExpires",
    ]);
    expect(idleCompactionChoicePatch(legacy, "beforeCacheExpires")).toEqual({
      compactIdleThreads: true,
    });
    expect(idleCompactionChoicePatch(legacy, "onReturn")).toEqual({
      compactIdleThreads: false,
    });
  });
});
