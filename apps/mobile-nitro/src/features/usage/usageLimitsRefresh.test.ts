import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { layoutForecastChart } from "@t3tools/client-runtime/fork/quota-forecast-chart";
import { refreshUsageLimits, usageLimitsEmptyState } from "@t3tools/client-runtime/state/usage";
import {
  flattenThemeColor,
  getMobileThemeVariables,
  themeAccentWithContrast,
  themeColorContrastRatio,
  themeColorWithAlpha,
} from "@t3tools/shared/mobileTheme";
import type { LimitSourcePresentations } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import {
  buildQuotaForecastChartSvg,
  FORECAST_PLOT_BOTTOM,
  FORECAST_PLOT_TOP,
  GLOBAL_RESET_COLOR,
} from "../../fork/quotaForecast/quotaForecastChartSvg.ts";

type RefreshResult = AsyncResult.AsyncResult<void, string>;

const state = vi.hoisted(() => ({
  refresh: (_environmentId: string): Promise<RefreshResult> => {
    throw new Error("refresh not set up");
  },
}));
vi.mock("../../state/server.ts", async () => {
  const Effect = await import("effect/Effect");
  return {
    serverEnvironment: {
      refreshProviders: {
        label: "refresh providers",
        run: (_registry: unknown, input: { readonly environmentId: string }) =>
          Effect.promise(() => state.refresh(input.environmentId)).pipe(
            Effect.flatMap((result) =>
              result._tag === "Failure" ? Effect.failCause(result.cause) : Effect.void,
            ),
          ),
      },
    },
  };
});

import {
  environmentIdsKey,
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
} from "./usageLimitsRefresh.ts";

const success: RefreshResult = AsyncResult.success(undefined);
const failure: RefreshResult = AsyncResult.failure(Cause.fail("offline"));

function setup(refresh: (environmentId: string) => Promise<RefreshResult>) {
  state.refresh = refresh;
  const registry = AtomRegistry.make();
  return {
    registry,
    failures: (ids: readonly EnvironmentId[]) => {
      const atom = limitsRefreshFailuresAtom(environmentIdsKey(ids));
      registry.mount(atom);
      return registry.get(atom);
    },
  };
}

it("keeps a newer environment failure when an older refresh finishes", async () => {
  const a = EnvironmentId.make("mobile-limits-a");
  const b = EnvironmentId.make("mobile-limits-b");
  const pending = Promise.withResolvers<RefreshResult>();
  const { registry, failures } = setup((environmentId) =>
    environmentId === a ? pending.promise : Promise.resolve(failure),
  );
  failures([a, b]);
  const first = refreshEnvironmentLimits(registry, new Map(), a);
  await refreshEnvironmentLimits(registry, new Map(), b, { automatic: true });
  expect(failures([a, b])).toEqual([b]);
  pending.resolve(success);
  await first;
  expect(failures([a, b])).toEqual([b]);
});

it("does not let an older refresh clear a newer failure for the same environment", async () => {
  const a = EnvironmentId.make("mobile-limits-race-a");
  const b = EnvironmentId.make("mobile-limits-race-b");
  const aFirst = Promise.withResolvers<RefreshResult>();
  const bFirst = Promise.withResolvers<RefreshResult>();
  let aCalls = 0;
  const { registry, failures } = setup((environmentId) =>
    environmentId === b
      ? bFirst.promise
      : ++aCalls === 1
        ? aFirst.promise
        : Promise.resolve(failure),
  );
  failures([a, b]);
  const older = Promise.all([
    refreshEnvironmentLimits(registry, new Map(), a, { automatic: true }),
    refreshEnvironmentLimits(registry, new Map(), b, { automatic: true }),
  ]);
  aFirst.resolve(success);
  await refreshUsageLimits(new Map(), a, () => aFirst.promise);
  await refreshEnvironmentLimits(registry, new Map(), a);
  expect(failures([a])).toEqual([a]);
  bFirst.resolve(success);
  await older;
  expect(failures([a, b])).toEqual([a]);
});

it("skips an automatic refresh inside the throttle window without touching the outcome", async () => {
  const a = EnvironmentId.make("mobile-limits-throttle");
  const { registry, failures } = setup(() => Promise.resolve(failure));
  failures([a]);
  await refreshEnvironmentLimits(registry, new Map(), a);
  expect(failures([a])).toEqual([a]);
  state.refresh = () => Promise.resolve(success);
  await refreshEnvironmentLimits(registry, new Map(), a, { automatic: true });
  expect(failures([a])).toEqual([a]);
  await refreshEnvironmentLimits(registry, new Map(), a);
  expect(failures([a])).toEqual([]);
});

it("retries immediately when pool coverage is lost after a failed full refresh", async () => {
  const a = EnvironmentId.make("mobile-limits-coverage-loss-a");
  const b = EnvironmentId.make("mobile-limits-coverage-loss-b");
  const poolSource = (coversWholePool: boolean) => ({
    id: UsageLimitSourceId.make("pool"),
    kind: "pool" as const,
    label: "Pool",
    checkedAt: "2026-12-30T12:00:00.000Z",
    poolId: "shared",
    coversWholePool,
    accounts: [],
  });
  const alone: LimitSourcePresentations = new Map([
    [
      a,
      {
        connection: { phase: "connected" },
        serverConfig: { usageLimitSources: [poolSource(false)] },
      },
    ],
  ]);
  const covered: LimitSourcePresentations = new Map([
    ...alone,
    [
      b,
      {
        connection: { phase: "connected" },
        serverConfig: { usageLimitSources: [poolSource(true)] },
      },
    ],
  ]);
  const { registry, failures } = setup(() => Promise.resolve(failure));
  failures([a]);
  await refreshEnvironmentLimits(registry, alone, a, { automatic: true });
  expect(failures([a])).toEqual([a]);
  state.refresh = () => Promise.resolve(success);
  await refreshEnvironmentLimits(registry, covered, a, { automatic: true });
  await refreshEnvironmentLimits(registry, alone, a, { automatic: true });
  expect(failures([a])).toEqual([]);
});

it("classifies empty usage limits by selected environment connection phase", () => {
  const a = EnvironmentId.make("env-a");
  const b = EnvironmentId.make("env-b");
  const c = EnvironmentId.make("env-c");
  const env = (
    label: string,
    phase: "connected" | "reconnecting" | "offline" | "available",
    options?: { readonly enabled?: boolean; readonly awaitingApproval?: true },
  ) => ({
    entry: { enabled: options?.enabled ?? true, target: { label } },
    connection: {
      phase,
      ...(options?.awaitingApproval ? { awaitingApproval: true as const } : {}),
    },
  });
  const none = { awaitingApprovalIds: [], awaitingApprovalLabels: [] };
  expect(usageLimitsEmptyState(new Map())).toEqual({ kind: "no-selection" });
  expect(
    usageLimitsEmptyState(new Map([[a, env("Laptop", "available", { enabled: false })]])),
  ).toEqual({ kind: "no-selection" });
  expect(usageLimitsEmptyState(new Map([[a, env("Laptop", "connected")]]))).toEqual({
    kind: "no-limits",
  });
  expect(usageLimitsEmptyState(new Map([[a, env("Laptop", "reconnecting")]]))).toEqual({
    kind: "reconnecting",
    environmentIds: [a],
    labels: ["Laptop"],
    allSelected: true,
    ...none,
  });
  expect(
    usageLimitsEmptyState(
      new Map([[a, env("Laptop", "reconnecting", { awaitingApproval: true })]]),
    ),
  ).toEqual({ kind: "awaiting-approval", environmentIds: [a], labels: ["Laptop"] });
  expect(usageLimitsEmptyState(new Map([[a, env("Laptop", "offline")]]))).toEqual({
    kind: "disconnected",
    environmentIds: [a],
    labels: ["Laptop"],
    allSelected: true,
    ...none,
  });
  expect(
    usageLimitsEmptyState(
      new Map([
        [a, env("Laptop", "offline")],
        [b, env("Desktop", "reconnecting")],
      ]),
    ),
  ).toEqual({
    kind: "disconnected",
    environmentIds: [a, b],
    labels: ["Laptop", "Desktop"],
    allSelected: true,
    ...none,
  });
  expect(
    usageLimitsEmptyState(
      new Map([
        [a, env("Server", "connected")],
        [b, env("Laptop", "offline")],
        [c, env("Desktop", "offline")],
      ]),
    ),
  ).toEqual({
    kind: "disconnected",
    environmentIds: [b, c],
    labels: ["Laptop", "Desktop"],
    allSelected: false,
    ...none,
  });
  expect(
    usageLimitsEmptyState(
      new Map([
        [a, env("Laptop", "reconnecting", { awaitingApproval: true })],
        [b, env("Desktop", "offline")],
      ]),
    ),
  ).toEqual({
    kind: "disconnected",
    environmentIds: [b],
    labels: ["Desktop"],
    allSelected: false,
    awaitingApprovalIds: [a],
    awaitingApprovalLabels: ["Laptop"],
  });
});

it("renders the forecast chart reset rule with >= 3:1 effective contrast after stroke opacity", () => {
  const nowMs = 1_765_728_000_000;
  const series = {
    startMs: nowMs - 3_600_000,
    nowMs,
    endMs: nowMs + 7_200_000,
    historyPoints: [
      { tsMs: nowMs - 3_600_000, remaining: 80, phase: "history" as const },
      { tsMs: nowMs, remaining: 60, phase: "history" as const },
    ],
    forecastPoints: [
      { tsMs: nowMs, remaining: 60, phase: "forecast" as const },
      { tsMs: nowMs + 7_200_000, remaining: 20, phase: "forecast" as const },
    ],
    firstDepletionAtMs: null,
  };
  const chart = layoutForecastChart(
    series,
    { left: 40, right: 312, top: FORECAST_PLOT_TOP, bottom: FORECAST_PLOT_BOTTOM },
    100,
    {
      provider: "claude",
      kind: "scheduled",
      predictedAtMs: nowMs + 3_600_000,
      trackerName: "Tracker",
      trackerUrl: "https://example.test",
      postResetPoints: [
        { tsMs: nowMs + 3_600_000, remaining: 40, phase: "forecast" },
        { tsMs: nowMs + 3_600_000, remaining: 100, phase: "forecast" },
        { tsMs: nowMs + 7_200_000, remaining: 80, phase: "forecast" },
      ],
    },
  );
  for (const [themeId, appearance] of [
    ["t3-code", "light"],
    ["t3-code", "dark"],
    ["grove", "dark"],
  ] as const) {
    const vars = getMobileThemeVariables(themeId, appearance);
    const surface = vars["--color-grouped-card"];
    const svg = buildQuotaForecastChartSvg({
      width: 320,
      plotLeft: 40,
      plotWidth: 272,
      yTicks: [
        { value: 0, label: "0" },
        { value: 100, label: "100" },
      ],
      series,
      reserve: null,
      chart,
      color: "#d97757",
      surface,
      grid: vars["--color-subtle"],
      nowRule: vars["--color-subtle"],
      warning: "#eab308",
      danger: "#ef4444",
      globalResetColor: themeAccentWithContrast(GLOBAL_RESET_COLOR, [surface], 3),
    });
    const resetRule = svg.match(/<path[^>]*stroke-width="1\.2"[^>]*\/>/)?.[0];
    expect(resetRule).toBeDefined();
    const stroke = resetRule!.match(/stroke="([^"]+)"/)?.[1];
    const opacity = Number(resetRule!.match(/stroke-opacity="([^"]+)"/)?.[1] ?? 1);
    const effective = flattenThemeColor(themeColorWithAlpha(stroke!, opacity), surface);
    expect(themeColorContrastRatio(effective, surface)).toBeGreaterThanOrEqual(3);
  }
});
