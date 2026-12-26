import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentPresentationWithProviders } from "@t3tools/client-runtime/state/presentation";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  GetQuotaForecastBudgetsResult,
  GetQuotaForecastHistoryResult,
} from "@t3tools/contracts/fork/quotaForecast";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { environmentPresentations } from "../../state/presentation";
import { QuotaForecastTab } from "./QuotaForecastTab";
import { quotaForecastBudgetsAtom, quotaForecastHistoryAtom } from "./quotaForecastState";

const NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");
const FORECAST_NOW_MS = Date.parse("2030-06-15T12:00:00.000Z");
const CHECKED_AT = "2026-12-20T11:59:00.000Z";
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
  readonly settingsUsageLimitSources?: Readonly<
    Record<string, { readonly kind: string; readonly enabled: boolean }>
  >;
  readonly historyResult?: AsyncResult.AsyncResult<GetQuotaForecastHistoryResult, unknown>;
  readonly budgetsResult?: AsyncResult.AsyncResult<GetQuotaForecastBudgetsResult, unknown>;
}

function makeRegistry(providers: ReadonlyArray<ServerProvider>, options?: RegistryOptions) {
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
      ...(options?.settingsUsageLimitSources
        ? { settings: { usageLimitSources: options.settingsUsageLimitSources } }
        : {}),
    },
    refusedRouteIds: [],
  } as unknown as EnvironmentPresentationWithProviders;

  const presentations = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
    [ENV_ID, presentation],
  ]);
  const historyAtom = quotaForecastHistoryAtom(presentations, ENV_ID, SEVEN_DAY_QUERY_INPUT);
  const budgetsAtom = quotaForecastBudgetsAtom({
    environmentId: ENV_ID,
    input: ENV_ID,
  });
  const initialValues = [
    Atom.initialValue(environmentPresentations.presentationsWithProvidersAtom, presentations),
    ...(options?.historyResult !== undefined
      ? [Atom.initialValue(historyAtom, options.historyResult)]
      : []),
    ...(options?.budgetsResult !== undefined
      ? [Atom.initialValue(budgetsAtom, options.budgetsResult)]
      : []),
  ];
  const registry = AtomRegistry.make({ initialValues });
  registry.mount(environmentPresentations.presentationsWithProvidersAtom);
  if (options?.budgetsResult !== undefined) {
    registry.mount(budgetsAtom);
  }
  if (options?.historyResult !== undefined) {
    registry.mount(historyAtom);
  }
  return registry;
}

const weeklyAndFiveHour = [
  {
    id: "seven_day",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent: 30,
    windowDurationMins: 10_080,
    resetsAt: "2026-12-23T12:00:00.000Z",
  },
  {
    id: "five_hour",
    kind: "session" as const,
    label: "Session",
    usedPercent: 20,
    windowDurationMins: 300,
    resetsAt: "2026-12-20T15:00:00.000Z",
  },
];

const agyWindows = [
  {
    id: "gemini-session",
    kind: "session" as const,
    label: "Gemini · Session",
    usedPercent: 40,
    windowDurationMins: 300,
    resetsAt: "2026-12-20T15:00:00.000Z",
  },
  {
    id: "3p-session",
    kind: "session" as const,
    label: "Claude and GPT · Session",
    usedPercent: 15,
    windowDurationMins: 300,
    resetsAt: "2026-12-20T15:00:00.000Z",
  },
];

describe("QuotaForecastTab persistence", () => {
  it("keeps the auto-selected provider when Claude arrives while mounted and across remounts", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const codex = makeProvider("codex", weeklyAndFiveHour);
    const claude = makeProvider("claudeAgent", weeklyAndFiveHour);

    {
      using stack = new DisposableStack();
      const codexOnly = stack.adopt(makeRegistry([codex]), (value) => value.dispose());
      const withClaude = stack.adopt(makeRegistry([claude, codex]), (value) => value.dispose());
      await using screen = await render(
        <RegistryContext.Provider value={codexOnly}>
          <QuotaForecastTab now={NOW_MS} refreshRef={null} />
        </RegistryContext.Provider>,
        { router: false }, // QuotaForecastTab renders standalone without router context.
      );
      await expect
        .element(screen.getByRole("button", { name: "Codex" }))
        .toHaveAttribute("aria-pressed", "true");

      await screen.rerender(
        <RegistryContext.Provider value={withClaude}>
          <QuotaForecastTab now={NOW_MS} refreshRef={null} />
        </RegistryContext.Provider>,
      );
      await expect
        .element(screen.getByRole("button", { name: "Codex" }))
        .toHaveAttribute("aria-pressed", "true");
    }

    {
      using stack = new DisposableStack();
      const registry = stack.adopt(makeRegistry([claude, codex]), (value) => value.dispose());
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <QuotaForecastTab now={NOW_MS} refreshRef={null} />
        </RegistryContext.Provider>,
        { router: false }, // QuotaForecastTab renders standalone without router context.
      );
      await expect
        .element(screen.getByRole("button", { name: "Codex" }))
        .toHaveAttribute("aria-pressed", "true");
    }
    window.localStorage.clear();
  });

  it("keeps an auto-selected Antigravity model family after switching to another provider", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const codex = makeProvider("codex", weeklyAndFiveHour);
    const agyClaudeOnly = makeProvider("antigravity", [agyWindows[1]!]);
    const agyBoth = makeProvider("antigravity", agyWindows);

    {
      using stack = new DisposableStack();
      const initial = stack.adopt(makeRegistry([codex, agyClaudeOnly]), (value) => value.dispose());
      const withGemini = stack.adopt(makeRegistry([codex, agyBoth]), (value) => value.dispose());
      await using screen = await render(
        <RegistryContext.Provider value={initial}>
          <QuotaForecastTab now={NOW_MS} refreshRef={null} />
        </RegistryContext.Provider>,
        { router: false }, // QuotaForecastTab renders standalone without router context.
      );
      await screen.getByRole("button", { name: "Antigravity" }).click();
      await screen.getByRole("button", { name: "Codex" }).click();
      await screen.rerender(
        <RegistryContext.Provider value={withGemini}>
          <QuotaForecastTab now={NOW_MS} refreshRef={null} />
        </RegistryContext.Provider>,
      );
      await screen.getByRole("button", { name: "Antigravity" }).click();
      await expect
        .element(screen.getByRole("button", { name: "Claude & GPT" }))
        .toHaveAttribute("aria-pressed", "true");
    }
    window.localStorage.clear();
  });

  it("persists explicit provider, 5-hour scale, horizon, and Antigravity model family across remounts", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const claude = makeProvider("claudeAgent", weeklyAndFiveHour);
    const agy = makeProvider("antigravity", agyWindows);

    {
      using stack = new DisposableStack();
      const registry = stack.adopt(makeRegistry([claude, agy]), (value) => value.dispose());
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <QuotaForecastTab now={NOW_MS} refreshRef={null} />
        </RegistryContext.Provider>,
        { router: false }, // QuotaForecastTab renders standalone without router context.
      );
      await screen.getByRole("button", { name: "Antigravity" }).click();
      await screen.getByRole("button", { name: "weekly" }).click();
      await screen.getByRole("button", { name: "24h" }).click();
      await screen.getByRole("button", { name: "Claude & GPT" }).click();
    }

    {
      using stack = new DisposableStack();
      const registry = stack.adopt(makeRegistry([claude, agy]), (value) => value.dispose());
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <QuotaForecastTab now={NOW_MS} refreshRef={null} />
        </RegistryContext.Provider>,
        { router: false }, // QuotaForecastTab renders standalone without router context.
      );
      await expect
        .element(screen.getByRole("button", { name: "Antigravity" }))
        .toHaveAttribute("aria-pressed", "true");
      await expect.element(screen.getByRole("button", { name: "5 hours" })).toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: "24h" }))
        .toHaveAttribute("aria-pressed", "true");
      await expect
        .element(screen.getByRole("button", { name: "Claude & GPT" }))
        .toHaveAttribute("aria-pressed", "true");
    }
    window.localStorage.clear();
  });

  it("still responds to provider and scale clicks when localStorage rejects writes", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const claude = makeProvider("claudeAgent", weeklyAndFiveHour);
    const codex = makeProvider("codex", weeklyAndFiveHour);

    {
      using _quotaError = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      });
      using _consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      using stack = new DisposableStack();
      const registry = stack.adopt(makeRegistry([claude, codex]), (value) => value.dispose());
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <QuotaForecastTab now={NOW_MS} refreshRef={null} />
        </RegistryContext.Provider>,
        { router: false }, // QuotaForecastTab renders standalone without router context.
      );
      await screen.getByRole("button", { name: "Codex" }).click();
      await screen.getByRole("button", { name: "14d" }).click();
      await expect
        .element(screen.getByRole("button", { name: "Codex" }))
        .toHaveAttribute("aria-pressed", "true");
      await expect
        .element(screen.getByRole("button", { name: "14d" }))
        .toHaveAttribute("aria-pressed", "true");

      await screen.getByRole("button", { name: "weekly" }).click();
      await expect.element(screen.getByRole("button", { name: "5 hours" })).toBeVisible();
    }
    removeLocalStorageItem("t3code:quota-forecast-preferences:v1");
  });
});

describe("QuotaForecastTab loading and shared history cache", () => {
  const forecastWindows = [
    {
      id: "seven_day",
      kind: "weekly" as const,
      label: "Weekly",
      usedPercent: 30,
      windowDurationMins: 10_080,
      resetsAt: "2030-06-18T12:00:00.000Z",
    },
    {
      id: "five_hour",
      kind: "session" as const,
      label: "Session",
      usedPercent: 20,
      windowDurationMins: 300,
      resetsAt: "2030-06-15T15:00:00.000Z",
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
                  sevenDay: { usedFraction: 0.2, resetsAt: "2030-06-18T12:00:00.000Z" },
                },
                families: {},
              },
              {
                id: "codex-1",
                provider: "codex",
                health: "healthy",
                disabled: false,
                windows: {
                  sevenDay: { usedFraction: 0.1, resetsAt: "2030-06-18T12:00:00.000Z" },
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
                  sevenDay: { usedFraction: 0.15, resetsAt: "2030-06-18T12:00:00.000Z" },
                },
                families: {},
              },
            ],
          },
        ],
      },
    ],
  };

  it("renders skeletons instead of a fabricated 0-drain chart while pool history is loading", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const claude = makeProvider("claudeAgent", forecastWindows);

    for (const poolSourceConfig of [
      { usageLimitSources: [{ id: "pool-1", kind: "pool" }] },
      { settingsUsageLimitSources: { "pool-1": { kind: "pool", enabled: true } } },
    ]) {
      using stack = new DisposableStack();
      const registry = stack.adopt(
        makeRegistry([claude], {
          ...poolSourceConfig,
          historyResult: AsyncResult.initial(true),
        }),
        (value) => value.dispose(),
      );
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <QuotaForecastTab now={FORECAST_NOW_MS} refreshRef={null} />
        </RegistryContext.Provider>,
        { router: false }, // QuotaForecastTab renders standalone without router context.
      );

      await expect.element(screen.getByText("Pool remaining")).toBeVisible();
      await expect.element(screen.getByText("70%").first()).toBeVisible();
      await expect.element(screen.getByText("Accounts in this pool")).toBeVisible();
      await expect
        .element(screen.getByRole("status", { name: "Loading Claude quota forecast" }))
        .toBeInTheDocument();
      expect(screen.container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0);
      expect(screen.container.querySelector('svg[role="img"]')).toBeNull();
      expect(screen.container.textContent).not.toContain("Awaiting history");
      expect(screen.container.textContent).not.toContain("Idle");
    }
    window.localStorage.clear();
  });

  it("reuses one shared history cache across provider switches, 7d/14d switches, and remounts", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const claude = makeProvider("claudeAgent", forecastWindows);
    const codex = makeProvider("codex", forecastWindows);

    using stack = new DisposableStack();
    const registry = stack.adopt(
      makeRegistry([claude, codex], {
        usageLimitSources: [{ id: "pool-1", kind: "pool" }],
        historyResult: AsyncResult.success(multiProviderHistory),
      }),
      (value) => value.dispose(),
    );

    {
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <QuotaForecastTab now={FORECAST_NOW_MS} refreshRef={null} />
        </RegistryContext.Provider>,
        { router: false }, // QuotaForecastTab renders standalone without router context.
      );

      await expect.element(screen.getByText("10.0%/h")).toBeVisible();
      await expect.element(screen.getByText("Measured from history")).toBeVisible();
      await expect
        .element(
          screen.getByRole("img", { name: "Claude pooled quota history and sawtooth forecast" }),
        )
        .toBeVisible();

      await screen.getByRole("button", { name: "Codex" }).click();
      await expect.element(screen.getByText("5.0%/h")).toBeVisible();
      await expect
        .element(
          screen.getByRole("img", { name: "Codex pooled quota history and sawtooth forecast" }),
        )
        .toBeVisible();

      await screen.getByRole("button", { name: "14d" }).click();
      await expect.element(screen.getByText("5.0%/h")).toBeVisible();
      expect(screen.container.querySelector('[role="status"]')).toBeNull();
    }

    {
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <QuotaForecastTab now={FORECAST_NOW_MS} refreshRef={null} />
        </RegistryContext.Provider>,
        { router: false }, // QuotaForecastTab renders standalone without router context.
      );

      await expect.element(screen.getByText("5.0%/h")).toBeVisible();
      await expect
        .element(
          screen.getByRole("img", { name: "Codex pooled quota history and sawtooth forecast" }),
        )
        .toBeVisible();
      expect(screen.container.querySelector('[role="status"]')).toBeNull();
    }
    window.localStorage.clear();
  });

  it("exits loading skeletons and shows the error when history loading fails", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const claude = makeProvider("claudeAgent", forecastWindows);

    using stack = new DisposableStack();
    const registry = stack.adopt(
      makeRegistry([claude], {
        usageLimitSources: [{ id: "pool-1", kind: "pool" }],
        historyResult: AsyncResult.failure(Cause.fail(new Error("Pool unavailable")), {
          waiting: true,
        }),
      }),
      (value) => value.dispose(),
    );

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <QuotaForecastTab now={FORECAST_NOW_MS} refreshRef={null} />
      </RegistryContext.Provider>,
      { router: false }, // QuotaForecastTab renders standalone without router context.
    );

    await expect.element(screen.getByText("Pool unavailable")).toBeVisible();
    await expect
      .element(
        screen.getByRole("img", { name: "Claude pooled quota history and sawtooth forecast" }),
      )
      .toBeVisible();
    expect(screen.container.querySelector('[role="status"]')).toBeNull();
    window.localStorage.clear();
  });

  it("prefers a connected pool environment over an offline environment with cached pool settings", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const claude = makeProvider("claudeAgent", forecastWindows);
    const offlineEnvId = EnvironmentId.make("env-offline");
    const connectedEnvId = EnvironmentId.make("env-connected");

    const offlinePresentation = {
      entry: { target: { _tag: "PrimaryConnectionTarget", label: "Offline" } },
      connection: { phase: "offline" },
      serverConfig: {
        providers: [],
        usageLimitSources: [],
        settings: {
          usageLimitSources: {
            "cached-pool": { kind: "pool", enabled: true },
          },
        },
      },
      refusedRouteIds: [],
    } as unknown as EnvironmentPresentationWithProviders;

    const connectedPresentation = {
      entry: { target: { _tag: "PrimaryConnectionTarget", label: "Connected" } },
      connection: { phase: "connected" },
      serverConfig: {
        providers: [claude],
        usageLimitSources: [
          {
            id: UsageLimitSourceId.make("live-pool"),
            kind: "pool",
            label: "Live Pool",
            checkedAt: CHECKED_AT,
            accounts: [],
          },
        ],
      },
      refusedRouteIds: [],
    } as unknown as EnvironmentPresentationWithProviders;

    const presentations = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
      [offlineEnvId, offlinePresentation],
      [connectedEnvId, connectedPresentation],
    ]);
    const offlineHistoryAtom = quotaForecastHistoryAtom(
      presentations,
      offlineEnvId,
      SEVEN_DAY_QUERY_INPUT,
    );
    const connectedHistoryAtom = quotaForecastHistoryAtom(
      presentations,
      connectedEnvId,
      SEVEN_DAY_QUERY_INPUT,
    );

    using stack = new DisposableStack();
    const registry = stack.adopt(
      AtomRegistry.make({
        initialValues: [
          Atom.initialValue(environmentPresentations.presentationsWithProvidersAtom, presentations),
          Atom.initialValue(
            offlineHistoryAtom,
            AsyncResult.failure(Cause.fail(new Error("Offline environment"))),
          ),
          Atom.initialValue(connectedHistoryAtom, AsyncResult.success(multiProviderHistory)),
        ],
      }),
      (value) => value.dispose(),
    );
    registry.mount(environmentPresentations.presentationsWithProvidersAtom);
    registry.mount(offlineHistoryAtom);
    registry.mount(connectedHistoryAtom);

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <QuotaForecastTab now={FORECAST_NOW_MS} refreshRef={null} />
      </RegistryContext.Provider>,
      { router: false }, // QuotaForecastTab renders standalone without router context.
    );

    await expect.element(screen.getByText("10.0%/h")).toBeVisible();
    await expect.element(screen.getByText("Measured from history")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Offline environment");
    window.localStorage.clear();
  });

  it("drops cached pool history when a configured pool source is removed while another remains enabled", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const claude = makeProvider("claudeAgent", forecastWindows);
    const makePoolPresentation = (
      sources: Record<
        string,
        { readonly kind: string; readonly url: string; readonly enabled: boolean }
      >,
    ) =>
      ({
        entry: { target: { _tag: "PrimaryConnectionTarget", label: "Local" } },
        connection: { phase: "connected" },
        serverConfig: {
          providers: [claude],
          usageLimitSources: Object.keys(sources).map((id) => ({
            id: UsageLimitSourceId.make(id),
            kind: "pool",
            label: id,
            checkedAt: CHECKED_AT,
            accounts: [],
          })),
          settings: { usageLimitSources: sources },
        },
        refusedRouteIds: [],
      }) as unknown as EnvironmentPresentationWithProviders;

    const twoPools = makePoolPresentation({
      "pool-1": { kind: "pool", url: "http://pool-1.test", enabled: true },
      "pool-2": { kind: "pool", url: "http://pool-2.test", enabled: true },
    });
    const onePool = makePoolPresentation({
      "pool-2": { kind: "pool", url: "http://pool-2.test", enabled: true },
    });
    const twoPoolsPresentations = new Map([[ENV_ID, twoPools]]);
    const onePoolPresentations = new Map([[ENV_ID, onePool]]);
    const initialHistoryAtom = quotaForecastHistoryAtom(
      twoPoolsPresentations,
      ENV_ID,
      SEVEN_DAY_QUERY_INPUT,
    );
    const updatedHistoryAtom = quotaForecastHistoryAtom(
      onePoolPresentations,
      ENV_ID,
      SEVEN_DAY_QUERY_INPUT,
    );

    using stack = new DisposableStack();
    const initialRegistry = stack.adopt(
      AtomRegistry.make({
        initialValues: [
          Atom.initialValue(
            environmentPresentations.presentationsWithProvidersAtom,
            twoPoolsPresentations,
          ),
          Atom.initialValue(initialHistoryAtom, AsyncResult.success(multiProviderHistory)),
        ],
      }),
      (value) => value.dispose(),
    );
    initialRegistry.mount(environmentPresentations.presentationsWithProvidersAtom);
    initialRegistry.mount(initialHistoryAtom);

    const updatedRegistry = stack.adopt(
      AtomRegistry.make({
        initialValues: [
          Atom.initialValue(
            environmentPresentations.presentationsWithProvidersAtom,
            onePoolPresentations,
          ),
          Atom.initialValue(initialHistoryAtom, AsyncResult.success(multiProviderHistory)),
          Atom.initialValue(updatedHistoryAtom, AsyncResult.initial(true)),
        ],
      }),
      (value) => value.dispose(),
    );
    updatedRegistry.mount(environmentPresentations.presentationsWithProvidersAtom);
    updatedRegistry.mount(initialHistoryAtom);
    updatedRegistry.mount(updatedHistoryAtom);

    await using screen = await render(
      <RegistryContext.Provider value={initialRegistry}>
        <QuotaForecastTab now={FORECAST_NOW_MS} refreshRef={null} />
      </RegistryContext.Provider>,
      { router: false }, // QuotaForecastTab renders standalone without router context.
    );
    await expect.element(screen.getByText("10.0%/h")).toBeVisible();

    await screen.rerender(
      <RegistryContext.Provider value={updatedRegistry}>
        <QuotaForecastTab now={FORECAST_NOW_MS} refreshRef={null} />
      </RegistryContext.Provider>,
    );
    await expect
      .element(screen.getByRole("status", { name: "Loading Claude quota forecast" }))
      .toBeInTheDocument();
    expect(screen.container.textContent).not.toContain("10.0%/h");
    window.localStorage.clear();
  });

  it("renders a monthly budget provider tab with remaining cap, burn rate, and billing accounts", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const claude = makeProvider("claudeAgent", forecastWindows);
    const budgetNowMs = Date.parse("2030-06-23T07:00:00.000Z");
    const budgetResult: GetQuotaForecastBudgetsResult = {
      now: budgetNowMs / 1000,
      budgets: [
        {
          id: "gcp",
          label: "GCP",
          currency: "USD",
          periodLabel: "2030-06 (PT)",
          periodStartAt: "2030-06-01T07:00:00Z",
          periodEndAt: "2030-07-01T07:00:00Z",
          checkedAt: "2030-06-23T07:00:00Z",
          billingEnabled: true,
          accounts: [
            {
              id: "acct-primary",
              label: "Primary Billing",
              active: false,
              spent: 36,
              cap: 80,
              credit: 100,
              rotateAt: 70,
            },
            {
              id: "acct-secondary",
              label: "Secondary Billing",
              active: true,
              spent: 32,
              cap: 80,
              credit: 100,
              rotateAt: 70,
            },
          ],
          points: [
            { ts: Date.parse("2030-06-01T07:00:00Z") / 1000, spent: 0 },
            { ts: Date.parse("2030-06-16T07:00:00Z") / 1000, spent: 47 },
            { ts: Date.parse("2030-06-23T07:00:00Z") / 1000, spent: 68 },
          ],
        },
      ],
    };

    using stack = new DisposableStack();
    const registry = stack.adopt(
      makeRegistry([claude], {
        usageLimitSources: [{ kind: "pool" }],
        historyResult: AsyncResult.success(multiProviderHistory),
        budgetsResult: AsyncResult.success(budgetResult),
      }),
      (value) => value.dispose(),
    );

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <QuotaForecastTab now={budgetNowMs} refreshRef={null} />
      </RegistryContext.Provider>,
      { router: false },
    );

    await screen.getByRole("button", { name: "GCP" }).click();

    await expect.element(screen.getByText("Budget remaining")).toBeVisible();
    await expect.element(screen.getByText("$92", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("of $160 cap")).toBeVisible();
    await expect.element(screen.getByText("$3/d")).toBeVisible();
    await expect.element(screen.getByText("+$92")).toBeVisible();
    await expect.element(screen.getByText("2030-06 (PT)")).toBeVisible();
    await expect.element(screen.getByText("Secondary Billing")).toBeVisible();
    await expect.element(screen.getByText("Primary Billing")).toBeVisible();
    await expect.element(screen.getByText("Active")).toBeVisible();
    await expect.element(screen.getByRole("img", { name: /GCP pooled quota/i })).toBeVisible();
    expect(screen.container.querySelector('[aria-label="Forecast horizon"]')).toBeNull();
    window.localStorage.clear();
  });

  it("falls back instead of hanging when a saved budget fails to load", async () => {
    using _guest = visitGuestPage();
    window.localStorage.setItem(
      "t3code:quota-forecast-preferences",
      JSON.stringify({ provider: "budget:gcp", horizon: "7d", family: null }),
    );
    const claude = makeProvider("claudeAgent", forecastWindows);
    using stack = new DisposableStack();
    const registry = stack.adopt(
      makeRegistry([claude], {
        usageLimitSources: [{ kind: "pool" }],
        historyResult: AsyncResult.success(multiProviderHistory),
        budgetsResult: AsyncResult.failure(Cause.fail(new Error("Budget request failed"))),
      }),
      (value) => value.dispose(),
    );

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <QuotaForecastTab now={FORECAST_NOW_MS} refreshRef={null} />
      </RegistryContext.Provider>,
      { router: false },
    );

    await expect.element(screen.getByText("Pool remaining")).toBeVisible();
    window.localStorage.clear();
  });

  it("keeps budgets with the same id from different environments separate and honors the environment filter", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const budgetNowMs = Date.parse("2030-06-23T07:00:00.000Z");
    const localEnvId = EnvironmentId.make("env-local");
    const vpsEnvId = EnvironmentId.make("env-vps");
    const claude = makeProvider("claudeAgent", forecastWindows);

    const makePresentation = (label: string) =>
      ({
        entry: { target: { _tag: "PrimaryConnectionTarget", label } },
        connection: { phase: "connected" },
        serverConfig: {
          providers: [claude],
          usageLimitSources: [],
        },
        refusedRouteIds: [],
      }) as unknown as EnvironmentPresentationWithProviders;

    const makeBudget = (
      id: string,
      label: string,
      accountLabel: string,
      spent: number,
    ): GetQuotaForecastBudgetsResult["budgets"][number] => ({
      id,
      label,
      currency: "USD",
      periodLabel: "2030-06 (PT)",
      periodStartAt: "2030-06-01T07:00:00Z",
      periodEndAt: "2030-07-01T07:00:00Z",
      checkedAt: "2030-06-23T07:00:00Z",
      billingEnabled: true,
      accounts: [{ id: `${id}-acct`, label: accountLabel, active: true, spent, cap: 100 }],
      points: [
        { ts: Date.parse("2030-06-01T07:00:00Z") / 1000, spent: 0 },
        { ts: Date.parse("2030-06-23T07:00:00Z") / 1000, spent },
      ],
    });

    const localBudgetsAtom = quotaForecastBudgetsAtom({
      environmentId: localEnvId,
      input: localEnvId,
    });
    const vpsBudgetsAtom = quotaForecastBudgetsAtom({
      environmentId: vpsEnvId,
      input: vpsEnvId,
    });

    using stack = new DisposableStack();
    const registry = stack.adopt(
      AtomRegistry.make({
        initialValues: [
          Atom.initialValue(
            environmentPresentations.presentationsWithProvidersAtom,
            new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
              [localEnvId, makePresentation("Local")],
              [vpsEnvId, makePresentation("VPS")],
            ]),
          ),
          Atom.initialValue(
            localBudgetsAtom,
            AsyncResult.success({
              now: budgetNowMs / 1000,
              budgets: [makeBudget("gcp", "GCP", "Local Billing", 20)],
            }),
          ),
          Atom.initialValue(
            vpsBudgetsAtom,
            AsyncResult.success({
              now: budgetNowMs / 1000,
              budgets: [
                makeBudget("gcp", "GCP", "VPS Billing", 60),
                makeBudget("aws", "AWS", "VPS AWS", 30),
              ],
            }),
          ),
        ],
      }),
      (value) => value.dispose(),
    );
    registry.mount(environmentPresentations.presentationsWithProvidersAtom);
    registry.mount(localBudgetsAtom);
    registry.mount(vpsBudgetsAtom);

    const refreshRef = { current: null as (() => void) | null };

    {
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <QuotaForecastTab now={budgetNowMs} refreshRef={refreshRef} />
        </RegistryContext.Provider>,
        { router: false }, // QuotaForecastTab renders standalone without router context.
      );

      await screen.getByRole("button", { name: "GCP · Local" }).click();
      await expect.element(screen.getByText("Local Billing")).toBeVisible();
      await expect.element(screen.getByText("$20 / $100 cap")).toBeVisible();

      await screen.getByRole("button", { name: "GCP · VPS" }).click();
      await expect.element(screen.getByText("VPS Billing")).toBeVisible();
      await expect.element(screen.getByText("$60 / $100 cap")).toBeVisible();

      await screen.rerender(
        <RegistryContext.Provider value={registry}>
          <QuotaForecastTab
            selectedEnvironmentIds={new Set([localEnvId])}
            now={budgetNowMs}
            refreshRef={refreshRef}
          />
        </RegistryContext.Provider>,
      );

      await expect.element(screen.getByRole("button", { name: "GCP" })).toBeVisible();
      expect(screen.container.textContent).not.toContain("VPS Billing");
      expect(screen.container.textContent).not.toContain("AWS");

      await screen.getByRole("button", { name: "GCP" }).click();
      await expect.element(screen.getByText("Local Billing")).toBeVisible();
      await expect.element(screen.getByText("$20 / $100 cap")).toBeVisible();

      using refreshSpy = vi.spyOn(registry, "refresh");
      refreshRef.current?.();
      expect(refreshSpy).toHaveBeenCalledWith(localBudgetsAtom);
      expect(refreshSpy).not.toHaveBeenCalledWith(vpsBudgetsAtom);
    }

    window.localStorage.setItem(
      "t3code:quota-forecast-preferences:v1",
      JSON.stringify({ provider: "budget:gcp", horizon: "7d", family: null }),
    );
    {
      await using screen = await render(
        <RegistryContext.Provider value={registry}>
          <QuotaForecastTab
            selectedEnvironmentIds={new Set([localEnvId])}
            now={budgetNowMs}
            refreshRef={null}
          />
        </RegistryContext.Provider>,
        { router: false }, // QuotaForecastTab renders standalone without router context.
      );
      await expect.element(screen.getByText("Local Billing")).toBeVisible();
      await vi.waitFor(() => {
        expect(
          JSON.parse(window.localStorage.getItem("t3code:quota-forecast-preferences:v1") ?? "{}")
            .provider,
        ).toBe("budget:env-local:gcp");
      });
    }
    window.localStorage.clear();
  });
});
