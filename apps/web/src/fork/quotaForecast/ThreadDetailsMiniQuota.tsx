import { useAtomValue } from "@effect/atom-react";
import { formatForecastTime } from "@t3tools/client-runtime/fork/quota-forecast-chart";
import {
  buildProviderLimitsPanelView,
  connectedServerEnvironment,
  poolEnvironment,
  resolveThreadMiniForecastTarget,
} from "@t3tools/client-runtime/fork/quota-forecast-view";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveProvidersForCwd } from "@t3tools/client-runtime/providerSkills";
import { Link } from "@tanstack/react-router";

import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { ThreadDetailsSection } from "../../components/chat/ThreadDetailsSection";
import { Skeleton } from "../../components/ui/skeleton";
import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
} from "../../components/usage/usagePagePreferences";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { GLOBAL_RESET_COLOR, QuotaForecastChart } from "./QuotaForecastChart";
import { useQuotaForecastPreferences } from "./quotaForecastPreferences";
import {
  requestUsageLimitProviderFocus,
  useQuotaForecastHistory,
  useQuotaGlobalResets,
} from "./quotaForecastState";

const PROVIDER_COLORS = {
  claude: "light-dark(#c45a37,#fa9079)",
  codex: "light-dark(#3976bf,#8bbafa)",
  agy: "#8c7bd1",
} as const;

const SEVEN_DAY_HISTORY_INPUT = {
  lookbackSeconds: 2 * 24 * 3_600,
  stepSeconds: 1_800,
} as const;

export function ThreadDetailsMiniQuota({
  environmentId,
  providerInstanceId,
  model,
  cwd,
}: {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly cwd: string | null;
}) {
  const providers = resolveProvidersForCwd(
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS,
    cwd,
  );
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const target = resolveThreadMiniForecastTarget(provider?.driver, model);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const preferences = useQuotaForecastPreferences();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const poolEnvId = poolEnvironment(presentations);
  const resetsEnvId = connectedServerEnvironment(presentations);
  const history = useQuotaForecastHistory(target ? poolEnvId : null, SEVEN_DAY_HISTORY_INPUT);
  const { predictions } = useQuotaGlobalResets(
    target && (target.providerId === "claude" || target.providerId === "codex")
      ? resetsEnvId
      : null,
    preferences.globalResetsEnabled,
  );

  if (!target) return null;

  const panel = buildProviderLimitsPanelView({
    presentations,
    providerId: target.providerId,
    expanded: false,
    preferences,
    familyOverride: target.family,
    history: history.data,
    historyError: history.error,
    globalResets: predictions,
    nowMs,
  });

  if (!panel.view) return null;

  const color = PROVIDER_COLORS[target.providerId];
  const waiting = panel.waitingForHistory;
  const globalReset = panel.view.globalReset;

  return (
    <ThreadDetailsSection
      headingId="thread-details-quota-forecast-heading"
      title="Quota forecast"
      showHeading={false}
    >
      <Link
        to="/usage"
        onClick={() => {
          saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
          requestUsageLimitProviderFocus(target.providerId);
        }}
        aria-label={`${panel.provider.label} quota forecast: ${panel.headlineValue} left. Open Limits`}
        className="group flex flex-col gap-1.5 rounded-xl px-2.5 py-2 text-xs outline-none transition-colors hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:bg-black/[0.06] dark:hover:bg-white/[0.06] dark:active:bg-white/[0.1]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <ProviderInstanceIcon
              driverKind={panel.provider.driver}
              displayName={panel.provider.label}
              indicatorBackground="var(--popover)"
              className="size-3.5 shrink-0"
              iconClassName="size-3.5"
            />
            <span className="font-semibold text-foreground tabular-nums">
              {panel.headlineValue}
            </span>
            <span className="text-muted-foreground">left</span>
          </span>
          {waiting && panel.takeaway.needsHistory ? (
            <Skeleton className="h-3.5 w-16" />
          ) : panel.takeaway.text ? (
            <span
              className={cn(
                "truncate tabular-nums",
                panel.takeaway.tone === "danger"
                  ? "font-medium text-destructive-foreground"
                  : panel.takeaway.tone === "warning"
                    ? "font-medium text-warning-foreground"
                    : "text-muted-foreground",
              )}
            >
              {panel.takeaway.text.replace(/ without reset$/, " (no reset)")}
            </span>
          ) : null}
        </div>

        {waiting ? (
          <Skeleton shape="card" className="h-[54px] w-full" />
        ) : (
          <QuotaForecastChart view={panel.view} color={color} mini />
        )}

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
              {globalReset.kind === "scheduled" ? "Official reset" : "Reset watch"}{" "}
              {formatForecastTime(globalReset.predictedAtMs)}
            </span>
          </div>
        ) : null}
      </Link>
    </ThreadDetailsSection>
  );
}
