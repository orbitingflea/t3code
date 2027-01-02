import { useAtomValue } from "@effect/atom-react";
import { formatForecastTime } from "@t3tools/client-runtime/fork/quota-forecast-chart";
import {
  buildProviderLimitsPanelView,
  connectedServerEnvironments,
  FORECAST_PROVIDERS,
  selectProviderLimitsQuery,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentPresentationWithProviders } from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { QuotaForecastProvider } from "@t3tools/contracts/fork/quotaForecast";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import {
  antigravityWindowGroup,
  collectLimitAccounts,
  collectLimitPools,
  filterAntigravityHubAccount,
  hubRoutes,
  instanceHubs,
  type LimitAccount,
  type LimitPool,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import type { MouseEvent } from "react";

import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { ThreadDetailsSection } from "../../components/chat/ThreadDetailsSection";
import {
  resolveThreadDetailsLimits,
  type ThreadDetailsLimits,
} from "../../components/chat/ThreadDetailsUsage.logic";
import { Skeleton } from "../../components/ui/skeleton";
import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
} from "../../components/usage/usagePagePreferences";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { GLOBAL_RESET_COLOR, QuotaForecastChart } from "./QuotaForecastChart";
import {
  updateQuotaForecastPreferences,
  useQuotaForecastPreferences,
} from "./quotaForecastPreferences";
import {
  requestUsageLimitProviderFocus,
  useQuotaForecastHistories,
  useQuotaGlobalResets,
} from "./quotaForecastState";

const PROVIDER_COLORS: Record<QuotaForecastProvider, string> = {
  claude: "light-dark(#c45a37,#fa9079)",
  codex: "light-dark(#3976bf,#8bbafa)",
  agy: "#8c7bd1",
};

const USAGE_PROVIDER_BY_FORECAST: Record<QuotaForecastProvider, UsageProviderKind> = {
  claude: "claude",
  codex: "codex",
  agy: "antigravity",
};

const DRIVER_BY_FORECAST = new Map(
  FORECAST_PROVIDERS.map((item) => [item.id, item.driver] as const),
);

function resolveMiniForecastTarget(
  resolved: ThreadDetailsLimits | null,
  provider: ServerProvider | undefined,
  model: string | null,
): {
  readonly driver: ServerProvider["driver"];
  readonly providerId: QuotaForecastProvider;
  readonly family?: string;
} | null {
  if (!resolved || !provider) return null;
  if (resolved.kind === "pool") {
    const drivers = new Set(
      resolved.windows.flatMap((win) => win.members.map((member) => member.account.driver)),
    );
    if (drivers.size !== 1) return null;
    const driver = [...drivers][0]!;
    const forecastProvider = FORECAST_PROVIDERS.find((item) => item.driver === driver);
    if (!forecastProvider) return null;
    if (forecastProvider.id !== "agy") return { driver, providerId: forecastProvider.id };
    const families = new Set(
      resolved.windows.map((win) => antigravityWindowGroup(win).key.toLowerCase()),
    );
    return families.size === 1 ? { driver, providerId: "agy", family: [...families][0]! } : null;
  }

  if (limitsNotice(resolved.limits) !== null) return null;
  const forecastProvider = FORECAST_PROVIDERS.find((item) => item.driver === provider.driver);
  if (!forecastProvider) return null;
  if (forecastProvider.id !== "agy") {
    return { driver: provider.driver, providerId: forecastProvider.id };
  }
  const filteredWindows = filterAntigravityHubAccount(
    { driver: "antigravity", usageLimits: resolved.limits },
    model,
  ).usageLimits.windows.filter((win) => win.kind === "session" || win.kind === "weekly");
  const families = new Set(
    filteredWindows.map((win) => antigravityWindowGroup(win).key.toLowerCase()),
  );
  return families.size === 1
    ? { driver: provider.driver, providerId: "agy", family: [...families][0]! }
    : null;
}

function buildMiniForecastPool(
  resolved: ThreadDetailsLimits | null,
  target: ReturnType<typeof resolveMiniForecastTarget>,
  provider: ServerProvider | undefined,
  environmentId: EnvironmentId,
  model: string | null,
  nowMs: number,
): LimitPool | undefined {
  if (!resolved || !target || !provider) return undefined;
  if (resolved.kind === "pool") {
    const accountsByKey = new Map<string, LimitAccount>();
    for (const win of resolved.windows) {
      for (const column of win.columns) accountsByKey.set(column.account.key, column.account);
    }
    return {
      driver: target.driver,
      accounts: [...accountsByKey.values()],
      windows: resolved.windows,
    };
  }
  const limits =
    target.providerId === "agy"
      ? filterAntigravityHubAccount({ driver: "antigravity", usageLimits: resolved.limits }, model)
          .usageLimits
      : resolved.limits;
  const singlePresentations = new Map([
    [
      environmentId,
      {
        entry: { target: { label: "" } },
        serverConfig: {
          providers: [{ ...provider, usageLimits: limits }],
          usageLimitSources: [],
        },
      },
    ],
  ]);
  return collectLimitPools(collectLimitAccounts(singlePresentations), nowMs).find(
    (item) => item.driver === target.driver,
  );
}

export function ThreadDetailsMiniQuota({
  environmentId,
  providerInstanceId,
  model,
  sources,
  cwd,
}: {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly sources: UsageLimitSourceSnapshots;
  readonly cwd: string | null;
}) {
  const providers = resolveProvidersForCwd(
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS,
    cwd,
  );
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const preferences = useQuotaForecastPreferences();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);

  const currentPresentation = presentations.get(environmentId);
  const resolved = currentPresentation
    ? resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, nowMs)
    : null;
  const target = resolveMiniForecastTarget(resolved, provider, model);
  const instanceRoutedHubs =
    provider && resolved?.kind === "pool" ? instanceHubs(provider, sources) : [];
  const routes =
    provider && instanceRoutedHubs.length > 0
      ? hubRoutes(instanceRoutedHubs, provider.driver, model)
      : null;
  const routedHubs =
    routes === null
      ? instanceRoutedHubs
      : instanceRoutedHubs.filter((hub) => hub.accounts.some(routes));
  const routedHubIds: ReadonlySet<UsageLimitSourceId> | null =
    resolved?.kind === "instance"
      ? new Set()
      : instanceRoutedHubs.length > 0
        ? new Set(routedHubs.map((hub) => hub.id))
        : null;
  const routedAccountKeysBySource: ReadonlyMap<UsageLimitSourceId, ReadonlySet<string>> | null =
    routes === null
      ? null
      : new Map(
          routedHubs.map((hub) => [
            hub.id,
            new Set(
              hub.accounts.filter(routes).map((account) => `${account.driver}\0${account.id}`),
            ),
          ]),
        );
  const pool = buildMiniForecastPool(resolved, target, provider, environmentId, model, nowMs);
  const scopedSources =
    currentPresentation && currentPresentation.serverConfig !== null && routedHubIds !== null
      ? (currentPresentation.serverConfig.usageLimitSources ?? [])
          .filter((source) => routedHubIds.has(source.id))
          .map((source) =>
            routes === null ? source : { ...source, accounts: source.accounts.filter(routes) },
          )
      : null;
  const scopedPresentation =
    currentPresentation && currentPresentation.serverConfig !== null && scopedSources !== null
      ? {
          ...currentPresentation,
          serverConfig: {
            ...currentPresentation.serverConfig,
            providers:
              resolved?.kind === "instance"
                ? provider
                  ? [provider]
                  : []
                : (currentPresentation.serverConfig.providers ?? []).filter((entry) =>
                    scopedSources.some((source) =>
                      source.accounts.some(
                        (account) =>
                          limitsNotice(account.usageLimits) === null &&
                          account.driver === entry.driver &&
                          account.workspaceId === entry.auth.workspaceId &&
                          account.email !== undefined &&
                          account.email.toLowerCase() === entry.auth.email?.toLowerCase(),
                      ),
                    ),
                  ),
            usageLimitSources: scopedSources,
            ...(currentPresentation.serverConfig.settings
              ? {
                  settings: {
                    ...currentPresentation.serverConfig.settings,
                    usageLimitSources: Object.fromEntries(
                      Object.entries(
                        currentPresentation.serverConfig.settings.usageLimitSources ?? {},
                      ).filter(([id]) => routedHubIds!.has(id as UsageLimitSourceId)),
                    ),
                  },
                }
              : {}),
          },
        }
      : currentPresentation;
  const scopedPresentations: ReadonlyMap<EnvironmentId, EnvironmentPresentationWithProviders> =
    scopedPresentation ? new Map([[environmentId, scopedPresentation]]) : new Map();

  const query =
    currentPresentation && target
      ? selectProviderLimitsQuery({
          presentations: scopedPresentations,
          pool,
          providerId: target.providerId,
          preferences,
          expanded: false,
          familyOverride: target.family,
          nowMs,
        })
      : null;
  const histories = useQuotaForecastHistories(
    query?.environmentIds ?? [],
    query?.historyInput ?? { lookbackSeconds: 172_800, stepSeconds: 1_800 },
    [],
    undefined,
    {
      environmentIds: query?.scopeEnvironmentIds,
      ...(routedHubIds !== null ? { sourceIds: [...routedHubIds].sort() } : {}),
    },
  );
  const scopedHistories =
    routedHubIds === null
      ? histories
      : histories.map((entry) =>
          entry.data === null
            ? entry
            : {
                ...entry,
                data: {
                  ...entry.data,
                  sources: entry.data.sources
                    .filter((source) => routedHubIds.has(source.sourceId))
                    .map((source) => {
                      const allowedKeys = routedAccountKeysBySource?.get(source.sourceId);
                      if (!allowedKeys) return source;
                      return {
                        ...source,
                        points: source.points.map((point) => ({
                          ...point,
                          accounts: point.accounts.filter((account) => {
                            const driver = DRIVER_BY_FORECAST.get(account.provider);
                            return (
                              driver !== undefined && allowedKeys.has(`${driver}\0${account.id}`)
                            );
                          }),
                        })),
                      };
                    }),
                },
              },
        );
  const resetsEnvIds = connectedServerEnvironments(scopedPresentations);
  const { predictions } = useQuotaGlobalResets(
    resetsEnvIds,
    preferences.globalResetsEnabled &&
      target !== null &&
      !query?.familyMissing &&
      (target.providerId === "claude" || target.providerId === "codex"),
  );

  if (!currentPresentation || !target || !query) return null;

  const panel = buildProviderLimitsPanelView({
    presentations: scopedPresentations,
    query,
    histories: scopedHistories,
    globalResets: predictions,
    showUsed,
    nowMs,
  });

  if (panel.remainingPct === null || (!panel.view && !panel.waitingForHistory)) return null;

  const color = PROVIDER_COLORS[target.providerId];
  const displayedRemaining = usageLimitDisplayPercent(Math.round(panel.remainingPct), showUsed);
  const globalReset = panel.view?.globalReset ?? null;
  const compactTakeaway = panel.takeaway?.replace(/ without reset$/, " (no reset)") ?? null;
  const ariaLabel = [
    `${panel.label} quota forecast: ${displayedRemaining}% ${showUsed ? "used" : "left"}`,
    ...(!panel.waitingForHistory && compactTakeaway ? [compactTakeaway] : []),
    ...(globalReset ? [`Official reset ${formatForecastTime(globalReset.predictedAtMs)}`] : []),
    "Open Limits",
  ].join(". ");

  return (
    <ThreadDetailsSection
      headingId="thread-details-quota-forecast-heading"
      title="Quota forecast"
      showHeading={false}
    >
      <Link
        to="/usage"
        onClick={(event: MouseEvent<HTMLAnchorElement>) => {
          if (event.defaultPrevented || event.button !== 0 || event.altKey) return;
          const current = readUsagePagePreferences();
          const usageProvider = USAGE_PROVIDER_BY_FORECAST[target.providerId];
          const nextHidden = current.hiddenProviders?.filter((item) => item !== usageProvider);
          const { hiddenProviders: _removed, ...rest } = current;
          saveUsagePagePreferences({
            ...rest,
            metric: "limits",
            ...(nextHidden && nextHidden.length > 0 ? { hiddenProviders: nextHidden } : {}),
          });
          if (panel.family) updateQuotaForecastPreferences({ family: panel.family });
          if (event.metaKey || event.ctrlKey || event.shiftKey) return;
          requestUsageLimitProviderFocus(target.providerId, {
            expand: panel.family !== undefined && panel.family !== "gemini",
          });
        }}
        aria-label={ariaLabel}
        className="group flex flex-col gap-1.5 rounded-xl px-2.5 py-2 text-xs outline-none transition-colors hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:bg-black/[0.06] dark:hover:bg-white/[0.06] dark:active:bg-white/[0.1]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <ProviderInstanceIcon
              driverKind={target.driver}
              displayName={panel.label}
              indicatorBackground="var(--popover)"
              className="size-3.5 shrink-0"
              iconClassName="size-3.5"
            />
            <span className="font-semibold text-foreground tabular-nums">
              {displayedRemaining}%
            </span>
            <span className="text-muted-foreground">{showUsed ? "used" : "left"}</span>
          </span>
          {panel.waitingForHistory ? (
            <Skeleton className="h-3.5 w-16" />
          ) : compactTakeaway ? (
            <span
              className={cn(
                "truncate tabular-nums",
                panel.takeawayTone === "danger"
                  ? "font-medium text-destructive-foreground"
                  : panel.takeawayTone === "warning"
                    ? "font-medium text-warning-foreground"
                    : "text-muted-foreground",
              )}
            >
              {compactTakeaway}
            </span>
          ) : null}
        </div>

        {panel.waitingForHistory ? (
          <Skeleton shape="card" className="h-[54px] w-full" />
        ) : panel.view ? (
          <QuotaForecastChart view={panel.view} color={color} mini />
        ) : null}

        {globalReset ? (
          <div
            className="flex items-center gap-1.5 truncate text-xs font-medium tabular-nums"
            style={{ color: GLOBAL_RESET_COLOR }}
          >
            <span
              aria-hidden
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: GLOBAL_RESET_COLOR }}
            />
            <span className="truncate">
              Official reset {formatForecastTime(globalReset.predictedAtMs)}
            </span>
          </div>
        ) : null}
      </Link>
    </ThreadDetailsSection>
  );
}
