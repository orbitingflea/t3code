import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentPresentationWithProviders } from "@t3tools/client-runtime/state/presentation";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  GetQuotaForecastBudgetsResult,
  GetQuotaForecastHistoryResult,
  GetQuotaGlobalResetsResult,
} from "@t3tools/contracts/fork/quotaForecast";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { environmentPresentations } from "../../state/presentation";
import { MergedUsageLimits } from "./MergedUsageLimits";
import {
  quotaForecastBudgetsAtom,
  quotaForecastHistoryAtom,
  quotaGlobalResetsAtom,
} from "./quotaForecastState";

const FORECAST_NOW_MS = Date.parse("2030-06-15T12:00:00.000Z");
const CHECKED_AT = "2030-06-15T11:59:00.000Z";
const ENV_ID = EnvironmentId.make("env-1");
const SEVEN_DAY_QUERY_INPUT = {
  lookbackSeconds: 172_800,
  stepSeconds: 1_800,
} as const;

function makeProvider(
  driver: "claudeAgent" | "codex" | "antigravity",
  windows: ServerProviderUsageLimits["windows"],
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "subscription",
      label: "Pro",
      email: `${driver}@example.com`,
    },
    checkedAt: CHECKED_AT,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: CHECKED_AT,
      windows,
    },
  };
}

function visitGuestPage(): Disposable {
  const previous = `${window.location.pathname}${window.location.search}`;
  window.history.replaceState(window.history.state, "", "/guest?share=test");
  return {
    [Symbol.dispose]: () => window.history.replaceState(window.history.state, "", previous),
  };
}

interface RegistryOptions {
  readonly usageLimitSources?: ReadonlyArray<{ readonly kind: string; readonly id?: string }>;
  readonly historyResult?: AsyncResult.AsyncResult<GetQuotaForecastHistoryResult, unknown>;
  readonly budgetsResult?: AsyncResult.AsyncResult<GetQuotaForecastBudgetsResult, unknown>;
  readonly globalResetsResult?: AsyncResult.AsyncResult<GetQuotaGlobalResetsResult, unknown>;
}

function makeFixture(providers: ReadonlyArray<ServerProvider>, options?: RegistryOptions) {
  const presentation = {
    entry: { target: { _tag: "PrimaryConnectionTarget", label: "Local" } },
    connection: { phase: "connected" },
    serverConfig: {
      providers,
      usageLimitSources: (options?.usageLimitSources ?? []).map((source, index) => ({
        id: UsageLimitSourceId.make(source.id ?? `source-${index}`),
        kind: source.kind,
        label: "Pool",
        checkedAt: CHECKED_AT,
        accounts: [],
      })),
    },
    refusedRouteIds: [],
  } as unknown as EnvironmentPresentationWithProviders;

  const presentations = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
    [ENV_ID, presentation],
  ]);
  const historyAtom = quotaForecastHistoryAtom(presentations, ENV_ID, SEVEN_DAY_QUERY_INPUT);
  const budgetsAtom = quotaForecastBudgetsAtom({ environmentId: ENV_ID, input: ENV_ID });
  const resetsAtom = quotaGlobalResetsAtom(ENV_ID);

  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(environmentPresentations.presentationsWithProvidersAtom, presentations),
      ...(options?.historyResult !== undefined
        ? [Atom.initialValue(historyAtom, options.historyResult)]
        : []),
      ...(options?.budgetsResult !== undefined
        ? [Atom.initialValue(budgetsAtom, options.budgetsResult)]
        : [
            Atom.initialValue(
              budgetsAtom,
              AsyncResult.success({ now: FORECAST_NOW_MS / 1000, budgets: [] }),
            ),
          ]),
      ...(options?.globalResetsResult !== undefined
        ? [Atom.initialValue(resetsAtom, options.globalResetsResult)]
        : [
            Atom.initialValue(
              resetsAtom,
              AsyncResult.success({ now: FORECAST_NOW_MS / 1000, predictions: [] }),
            ),
          ]),
    ],
    scheduleTask: (task) => {
      let active = true;
      queueMicrotask(() => {
        if (active) task();
      });
      return () => {
        active = false;
      };
    },
  });
  registry.mount(environmentPresentations.presentationsWithProvidersAtom);
  return { presentations, registry };
}

const claudeWindows = [
  {
    id: "five_hour",
    kind: "session" as const,
    label: "Session",
    usedPercent: 20,
    windowDurationMins: 300,
    resetsAt: "2030-06-15T15:00:00.000Z",
  },
  {
    id: "seven_day",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent: 30,
    windowDurationMins: 10_080,
    resetsAt: "2030-06-18T12:00:00.000Z",
  },
  {
    id: "seven_day_sonnet",
    kind: "weekly" as const,
    label: "Sonnet",
    usedPercent: 10,
    windowDurationMins: 10_080,
    resetsAt: "2030-06-18T12:00:00.000Z",
  },
];

const codexWindows = [
  {
    id: "primary",
    kind: "session" as const,
    label: "5h",
    usedPercent: 15,
    windowDurationMins: 300,
    resetsAt: "2030-06-15T16:00:00.000Z",
  },
  {
    id: "secondary",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent: 40,
    windowDurationMins: 10_080,
    resetsAt: "2030-06-19T12:00:00.000Z",
  },
];

const agyWindows = [
  {
    id: "gemini-session",
    kind: "session" as const,
    label: "Gemini · Session",
    usedPercent: 25,
    windowDurationMins: 300,
    resetsAt: "2030-06-15T15:30:00.000Z",
  },
  {
    id: "gemini-weekly",
    kind: "weekly" as const,
    label: "Gemini · Weekly",
    usedPercent: 35,
    windowDurationMins: 10_080,
    resetsAt: "2030-06-20T12:00:00.000Z",
  },
  {
    id: "3p-session",
    kind: "session" as const,
    label: "Claude & GPT · Session",
    usedPercent: 50,
    windowDurationMins: 300,
    resetsAt: "2030-06-15T16:30:00.000Z",
  },
  {
    id: "3p-weekly",
    kind: "weekly" as const,
    label: "Claude & GPT · Weekly",
    usedPercent: 60,
    windowDurationMins: 10_080,
    resetsAt: "2030-06-21T12:00:00.000Z",
  },
];

const multiProviderHistory: GetQuotaForecastHistoryResult = {
  now: FORECAST_NOW_MS / 1000,
  sources: [
    {
      sourceId: UsageLimitSourceId.make("pool-1"),
      label: "Local Pool",
      truncated: false,
      points: [
        {
          ts: FORECAST_NOW_MS / 1000 - 3_600,
          accounts: [
            {
              id: "claude-1",
              provider: "claude",
              health: "healthy",
              disabled: false,
              windows: {
                sevenDay: { usedFraction: 0.28, resetsAt: "2030-06-18T12:00:00.000Z" },
              },
              families: {},
            },
            {
              id: "codex-1",
              provider: "codex",
              health: "healthy",
              disabled: false,
              windows: {
                sevenDay: { usedFraction: 0.38, resetsAt: "2030-06-19T12:00:00.000Z" },
              },
              families: {},
            },
          ],
        },
        {
          ts: FORECAST_NOW_MS / 1000,
          accounts: [
            {
              id: "claude-1",
              provider: "claude",
              health: "healthy",
              disabled: false,
              windows: {
                sevenDay: { usedFraction: 0.3, resetsAt: "2030-06-18T12:00:00.000Z" },
              },
              families: {},
            },
            {
              id: "codex-1",
              provider: "codex",
              health: "healthy",
              disabled: false,
              windows: {
                sevenDay: { usedFraction: 0.4, resetsAt: "2030-06-19T12:00:00.000Z" },
              },
              families: {},
            },
          ],
        },
      ],
    },
  ],
};

describe("MergedUsageLimits", () => {
  it("stacks Claude, Codex, Antigravity, and monthly budgets on one page with per-provider Details expansion", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const claude = makeProvider("claudeAgent", claudeWindows);
    const codex = makeProvider("codex", codexWindows);
    const agy = makeProvider("antigravity", agyWindows);

    using stack = new DisposableStack();
    const { presentations, registry } = makeFixture([claude, codex, agy], {
      usageLimitSources: [{ id: "pool-1", kind: "pool" }],
      historyResult: AsyncResult.success(multiProviderHistory),
      budgetsResult: AsyncResult.success({
        now: FORECAST_NOW_MS / 1000,
        budgets: [
          {
            id: "gcp",
            label: "GCP",
            currency: "USD",
            periodLabel: "2030-06 (PT)",
            periodStartAt: "2030-06-01T07:00:00Z",
            periodEndAt: "2030-07-01T07:00:00Z",
            checkedAt: CHECKED_AT,
            billingEnabled: true,
            accounts: [
              { id: "acct-1", label: "Primary Billing", active: true, spent: 68, cap: 160 },
            ],
            points: [
              { ts: Date.parse("2030-06-01T07:00:00Z") / 1000, spent: 0 },
              { ts: Date.parse("2030-06-15T11:59:00Z") / 1000, spent: 68 },
            ],
          },
        ],
      }),
      globalResetsResult: AsyncResult.success({
        now: FORECAST_NOW_MS / 1000,
        predictions: [
          {
            provider: "codex",
            kind: "scheduled",
            predictedAt: "2030-06-17T08:00:00.000Z",
            resetType: "regular",
            summary: "Global reset scheduled",
            sourceUrl: "https://x.com/thsottiaux/status/1",
            trackerName: "codex-resets.com",
            trackerUrl: "https://codex-resets.com/",
          },
        ],
      }),
    });
    stack.defer(() => registry.dispose());

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <MergedUsageLimits
          presentations={presentations}
          selectedEnvironmentIds={null}
          now={FORECAST_NOW_MS}
        />
      </RegistryContext.Provider>,
      { router: false }, // MergedUsageLimits renders standalone without router context.
    );

    await expect.element(screen.getByRole("heading", { name: "Claude" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Codex" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Antigravity" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "GCP" })).toBeVisible();
    await expect.element(screen.getByText("$92", { exact: true }).first()).toBeVisible();
    await expect.element(screen.getByText(/Official reset/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Source" })).toBeVisible();

    // Secondary limits stay hidden in default 99% collapsed view.
    expect(screen.container.textContent).not.toContain("Additional limits");
    expect(screen.container.textContent).not.toContain("Claude & GPT · Weekly");

    // Expanding Antigravity reveals family switch and 3p secondary limits without affecting others.
    const agySection = screen.container.querySelector('[data-usage-limit-provider="agy"]')!;
    const agyDetailsButton = agySection.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    agyDetailsButton.click();

    await expect.element(screen.getByRole("button", { name: "Claude & GPT" })).toBeVisible();
    await expect.element(screen.getByText("Additional limits")).toBeVisible();
    await expect.element(screen.getByText("Claude & GPT · Weekly")).toBeVisible();
    window.localStorage.clear();
  });

  it("shows loading skeletons instead of fabricated curves while pool history is loading", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const claude = makeProvider("claudeAgent", claudeWindows);

    using stack = new DisposableStack();
    const { presentations, registry } = makeFixture([claude], {
      usageLimitSources: [{ id: "pool-1", kind: "pool" }],
      historyResult: AsyncResult.initial(true),
    });
    stack.defer(() => registry.dispose());

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <MergedUsageLimits
          presentations={presentations}
          selectedEnvironmentIds={null}
          now={FORECAST_NOW_MS}
        />
      </RegistryContext.Provider>,
      { router: false }, // MergedUsageLimits renders standalone without router context.
    );

    await expect
      .element(screen.getByRole("status", { name: "Loading Claude quota forecast" }))
      .toBeInTheDocument();
    expect(screen.container.querySelector('svg[role="img"]')).toBeNull();
    expect(screen.container.textContent).not.toContain("Idle");
    window.localStorage.clear();
  });

  it("exits loading skeletons and surfaces the error when history loading fails", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const claude = makeProvider("claudeAgent", claudeWindows);

    using stack = new DisposableStack();
    const { presentations, registry } = makeFixture([claude], {
      usageLimitSources: [{ id: "pool-1", kind: "pool" }],
      historyResult: AsyncResult.failure(Cause.fail(new Error("Pool unavailable")), {
        waiting: true,
      }),
    });
    stack.defer(() => registry.dispose());

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <MergedUsageLimits
          presentations={presentations}
          selectedEnvironmentIds={null}
          now={FORECAST_NOW_MS}
        />
      </RegistryContext.Provider>,
      { router: false }, // MergedUsageLimits renders standalone without router context.
    );

    await expect.element(screen.getByText("Pool unavailable")).toBeVisible();
    await expect
      .element(
        screen.getByRole("img", { name: "Claude pooled quota history and sawtooth forecast" }),
      )
      .toBeVisible();
    window.localStorage.clear();
  });
});
