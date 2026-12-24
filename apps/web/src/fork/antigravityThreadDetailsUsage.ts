import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  filterAntigravityHubAccount,
  hubRoutes,
  instanceHubs,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

import type { ThreadDetailsLimits } from "../components/chat/ThreadDetailsUsage.logic";

const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveAntigravityThreadDetailsLimitsFallback(
  provider: ServerProvider,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  if (provider.driver !== "antigravity") return null;
  const hubs = instanceHubs(provider, sources);
  const targetSources = hubs.length > 0 ? hubs : sources;
  const routes =
    hubs.length > 0
      ? hubRoutes(hubs, provider.driver, model)
      : (account: UsageLimitSourceAccount) => account.driver === provider.driver;
  const routed = targetSources.map((source) => ({
    ...source,
    accounts: source.accounts
      .filter(routes)
      .map((account) => filterAntigravityHubAccount(account, model)),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  const signedIn = providers.filter((entry) =>
    readable.some(
      (account) =>
        account.driver === entry.driver &&
        account.workspaceId === entry.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === entry.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}
