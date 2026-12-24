// oxlint-disable effecttsgo/node-builtin-import -- the path lists use the host's own delimiter.
import * as NodePath from "node:path";

import { resolveProviderInstanceEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

const PROVIDER_DRIVERS = new Map<UsageProviderKind, string>([
  ["claude", "claudeAgent"],
  ["codex", "codex"],
  ["antigravity", "antigravity"],
]);

// Same grant the built-in readers need: an enabled instance of the driver the user allowed.
export function allowedUsageProviders(settings: ServerSettings): ReadonlySet<UsageProviderKind> {
  const instances = Object.values(settings.providerInstances);
  const allowed = new Set<UsageProviderKind>();
  for (const [provider, driver] of PROVIDER_DRIVERS) {
    const granted = instances.some(
      (instance) =>
        instance.driver === driver &&
        instance.usageAccess === "allowed" &&
        resolveProviderInstanceEnabled(instance),
    );
    if (granted) allowed.add(provider);
  }
  return allowed;
}

export const configuredPaths = Effect.fn("extraUsageSources.configuredPaths")(function* (
  variable: string,
) {
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const paths = new Set<string>();
  for (const entry of environment[variable]?.split(NodePath.delimiter) ?? []) {
    const trimmed = entry.trim();
    if (trimmed) paths.add(NodePath.resolve(expandHomePath(trimmed, home)));
  }
  return [...paths];
});
