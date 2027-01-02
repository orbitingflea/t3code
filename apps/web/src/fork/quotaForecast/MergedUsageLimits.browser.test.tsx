import { RegistryContext } from "@effect/atom-react";
import { formatForecastWeekdayTime } from "@t3tools/client-runtime/fork/quota-forecast-chart";
import type { EnvironmentPresentationWithProviders } from "@t3tools/client-runtime/state/presentation";
import { EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  GetQuotaForecastBudgetsResult,
  GetQuotaForecastHistoryResult,
  GetQuotaGlobalResetsResult,
} from "@t3tools/contracts/fork/quotaForecast";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { fakeTimers, render } from "../../../test/render";
import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
} from "../../components/usage/usagePagePreferences";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { MergedUsageLimits } from "./MergedUsageLimits";
import { ThreadDetailsMiniQuota } from "./ThreadDetailsMiniQuota";
import {
  quotaForecastBudgetsAtom,
  quotaForecastHistoryAtom,
  quotaGlobalResetsAtom,
} from "./quotaForecastState";

const ENV_ID = EnvironmentId.make("env-1");
const NOW_MS = Date.parse("2030-06-15T12:00:00.000Z");
const CHECKED_AT = "2030-06-15T11:59:00.000Z";
const SEVEN_DAY_QUERY = { lookbackSeconds: 172_800, stepSeconds: 1_800 } as const;

function visitGuestPage(): Disposable {
  const previous = `${window.location.pathname}${window.location.search}`;
  window.history.replaceState(window.history.state, "", "/guest?share=test");
  return {
    [Symbol.dispose]: () => window.history.replaceState(window.history.state, "", previous),
  };
}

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
    usageLimits: { checkedAt: CHECKED_AT, windows },
  };
}

function makePresentations(providers: ReadonlyArray<ServerProvider>) {
  return new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
    [
      ENV_ID,
      {
        entry: { target: { _tag: "PrimaryConnectionTarget", label: "Local" } },
        connection: { phase: "connected", error: null, traceId: null },
        serverConfig: {
          providers,
          usageLimitSources: [
            {
              id: UsageLimitSourceId.make("pool-1"),
              kind: "pool",
              label: "Pool",
              checkedAt: CHECKED_AT,
              accounts: [],
            },
          ],
          settings: { usageLimitSources: {} },
        },
        refusedRouteIds: [],
      } as unknown as EnvironmentPresentationWithProviders,
    ],
  ]);
}

function makeRegistry(
  presentations: ReturnType<typeof makePresentations>,
  options: {
    readonly history: AsyncResult.AsyncResult<GetQuotaForecastHistoryResult, unknown>;
    readonly historySourceIds?: ReadonlyArray<UsageLimitSourceId>;
    readonly budgets: AsyncResult.AsyncResult<GetQuotaForecastBudgetsResult, unknown>;
    readonly globalResets?: AsyncResult.AsyncResult<GetQuotaGlobalResetsResult, unknown>;
    readonly permissions?: ReadonlyArray<"orchestration:read" | "diagnostics:read">;
    readonly extraProviders?: ReadonlyArray<
      readonly [EnvironmentId, ReadonlyArray<ServerProvider>]
    >;
  },
) {
  const initialValues = [
    Atom.initialValue(environmentPresentations.presentationsWithProvidersAtom, presentations),
    Atom.initialValue(
      quotaForecastHistoryAtom(presentations, ENV_ID, SEVEN_DAY_QUERY),
      options.history,
    ),
    ...(options.historySourceIds !== undefined
      ? [
          Atom.initialValue(
            quotaForecastHistoryAtom(
              presentations,
              ENV_ID,
              SEVEN_DAY_QUERY,
              options.historySourceIds,
            ),
            options.history,
          ),
        ]
      : []),
    Atom.initialValue(
      quotaForecastBudgetsAtom({ environmentId: ENV_ID, input: ENV_ID }),
      options.budgets,
    ),
    Atom.initialValue(
      environmentSession.sessionStateAtom(ENV_ID),
      AsyncResult.success({
        authenticated: true,
        auth: {
          policy: "loopback-browser" as const,
          bootstrapMethods: [],
          sessionMethods: [],
          sessionCookieName: TrimmedNonEmptyString.make("t3_session"),
        },
        ...(options.permissions !== undefined
          ? { permissions: options.permissions }
          : { scopes: ["diagnostics:read" as const] }),
      }),
    ),
    ...(options.globalResets !== undefined
      ? [Atom.initialValue(quotaGlobalResetsAtom(ENV_ID), options.globalResets)]
      : []),
    Atom.initialValue(
      serverEnvironment.providersValueAtom(ENV_ID),
      presentations.get(ENV_ID)?.serverConfig?.providers ?? [],
    ),
    ...(options.extraProviders ?? []).map(([envId, envProviders]) =>
      Atom.initialValue(serverEnvironment.providersValueAtom(envId), envProviders),
    ),
  ];
  const registry = AtomRegistry.make({
    initialValues,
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
  registry.mount(environmentSession.sessionStateAtom(ENV_ID));
  registry.mount(serverEnvironment.providersValueAtom(ENV_ID));
  for (const [envId] of options.extraProviders ?? []) {
    registry.mount(serverEnvironment.providersValueAtom(envId));
  }
  return registry;
}

describe("MergedUsageLimits", () => {
  it("stacks Claude, Codex, Antigravity, and monthly cloud budgets with per-provider Details and official reset overlay", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const presentations = makePresentations([
      makeProvider("claudeAgent", [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 30,
          resetsAt: "2030-06-15T15:00:00.000Z",
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 40,
          resetsAt: "2030-06-18T12:00:00.000Z",
        },
      ]),
      makeProvider("codex", [
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 50,
          resetsAt: "2030-06-19T12:00:00.000Z",
        },
      ]),
      makeProvider("antigravity", [
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini · Weekly",
          usedPercent: 20,
          resetsAt: "2030-06-18T12:00:00.000Z",
        },
        {
          id: "3p-weekly",
          kind: "weekly",
          label: "Claude & GPT · Weekly",
          usedPercent: 60,
          resetsAt: "2030-06-18T12:00:00.000Z",
        },
      ]),
    ]);

    using stack = new DisposableStack();
    const registry = stack.adopt(
      makeRegistry(presentations, {
        history: AsyncResult.success({
          now: NOW_MS / 1000,
          sources: [
            {
              sourceId: UsageLimitSourceId.make("pool-1"),
              label: "Pool",
              truncated: false,
              points: [
                {
                  ts: (NOW_MS - 3_600_000) / 1000,
                  accounts: [
                    {
                      id: "c1",
                      provider: "claude",
                      health: "healthy",
                      disabled: false,
                      windows: { sevenDay: { usedFraction: 0.35 } },
                      families: {},
                    },
                    {
                      id: "x1",
                      provider: "codex",
                      health: "healthy",
                      disabled: false,
                      windows: { sevenDay: { usedFraction: 0.45 } },
                      families: {},
                    },
                  ],
                },
                {
                  ts: NOW_MS / 1000,
                  accounts: [
                    {
                      id: "c1",
                      provider: "claude",
                      health: "healthy",
                      disabled: false,
                      windows: { sevenDay: { usedFraction: 0.4 } },
                      families: {},
                    },
                    {
                      id: "x1",
                      provider: "codex",
                      health: "healthy",
                      disabled: false,
                      windows: { sevenDay: { usedFraction: 0.5 } },
                      families: {},
                    },
                  ],
                },
              ],
            },
          ],
        }),
        budgets: AsyncResult.success({
          now: NOW_MS / 1000,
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
                { id: "g1", label: "GCP Main", active: true, spent: 24, cap: 130, reserve: 30 },
                { id: "g2", label: "GCP Low", active: false, spent: 122, cap: 130, reserve: 0 },
              ],
              points: [{ ts: NOW_MS / 1000, spent: 146 }],
            },
          ],
        }),
        globalResets: AsyncResult.success({
          now: NOW_MS / 1000,
          predictions: [
            {
              provider: "codex",
              kind: "scheduled",
              predictedAt: "2030-06-17T08:00:00.000Z",
              resetType: "regular",
              sourceUrl: "https://example.com/reset",
              trackerName: "codex-resets.com",
              trackerUrl: "https://codex-resets.com/",
            },
          ],
        }),
      }),
      (value) => value.dispose(),
    );

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <MergedUsageLimits presentations={presentations} now={NOW_MS} />
      </RegistryContext.Provider>,
      { router: false },
    );

    await expect.element(screen.getByRole("heading", { name: "Claude" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Codex" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Antigravity" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "GCP" })).toBeVisible();
    await expect.element(screen.getByText("$84").first()).toBeVisible();
    await expect.element(screen.getByText(/Official reset/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Source" })).toBeVisible();

    await page.getByRole("button", { name: "Details" }).nth(2).click();
    await expect.element(screen.getByRole("button", { name: "Claude & GPT" })).toBeVisible();
    await page.getByRole("button", { name: "Claude & GPT" }).click();
    await expect.element(screen.getByText("Additional limits")).toBeVisible();

    await page.getByRole("button", { name: "Details" }).nth(3).click();
    await expect.element(screen.getByText("GCP Low")).toBeVisible();
    await expect.element(screen.getByText("$8").first()).toHaveClass("text-warning-foreground");
  });

  it("shows loading skeletons while history is pending and surfaces budget error and empty-account cards", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const presentations = makePresentations([
      makeProvider("claudeAgent", [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 30,
          resetsAt: "2030-06-18T12:00:00.000Z",
        },
      ]),
    ]);
    using stack = new DisposableStack();
    const registry = stack.adopt(
      makeRegistry(presentations, {
        history: AsyncResult.initial(true),
        budgets: AsyncResult.success({
          now: NOW_MS / 1000,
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
              accounts: [],
              points: [],
              error: "Billing script timed out",
            },
            {
              id: "aws",
              label: "AWS",
              currency: "USD",
              periodLabel: "2030-06 (PT)",
              periodStartAt: "2030-06-01T07:00:00Z",
              periodEndAt: "2030-07-01T07:00:00Z",
              checkedAt: CHECKED_AT,
              billingEnabled: true,
              accounts: [],
              points: [],
            },
          ],
        }),
      }),
      (value) => value.dispose(),
    );

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <MergedUsageLimits presentations={presentations} now={NOW_MS} />
      </RegistryContext.Provider>,
      { router: false },
    );

    await expect
      .element(screen.getByRole("status", { name: "Loading Claude quota forecast" }))
      .toBeInTheDocument();
    await expect.element(screen.getByText("Billing script timed out")).toBeVisible();
    await expect
      .element(screen.getByText("No AWS monthly budget accounts reported yet."))
      .toBeVisible();
  });

  it("renders ThreadDetailsMiniQuota for the active provider and un-hides + focuses it on click", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    saveUsagePagePreferences({
      metric: "cost",
      windowDays: 30,
      hiddenProviders: ["codex", "claude"],
    });
    const codexProvider = makeProvider("codex", [
      {
        id: "secondary",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 47,
        resetsAt: "2030-06-19T12:00:00.000Z",
      },
    ]);
    const agyProvider = makeProvider("antigravity", [
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini · Weekly",
        usedPercent: 20,
        resetsAt: "2030-06-19T12:00:00.000Z",
      },
      {
        id: "3p-weekly",
        kind: "weekly",
        label: "Claude & GPT · Weekly",
        usedPercent: 60,
        resetsAt: "2030-06-19T12:00:00.000Z",
      },
    ]);
    const presentations = makePresentations([codexProvider, agyProvider]);
    using stack = new DisposableStack();
    const registry = stack.adopt(
      makeRegistry(presentations, {
        history: AsyncResult.success({ now: NOW_MS / 1000, sources: [] }),
        budgets: AsyncResult.success({ now: NOW_MS / 1000, budgets: [] }),
        globalResets: AsyncResult.success({
          now: NOW_MS / 1000,
          predictions: [
            {
              provider: "codex",
              kind: "scheduled",
              predictedAt: "2030-06-17T08:00:00.000Z",
              resetType: "regular",
              sourceUrl: "https://example.com/reset",
              trackerName: "codex-resets.com",
              trackerUrl: "https://codex-resets.com/",
            },
          ],
        }),
      }),
      (value) => value.dispose(),
    );

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ThreadDetailsMiniQuota
          environmentId={ENV_ID}
          providerInstanceId={codexProvider.instanceId}
          model="gpt-5.3-codex"
          sources={[]}
          cwd={null}
        />
        <ThreadDetailsMiniQuota
          environmentId={ENV_ID}
          providerInstanceId={agyProvider.instanceId}
          model="claude-sonnet-4-6"
          sources={[]}
          cwd={null}
        />
        <MergedUsageLimits presentations={presentations} now={NOW_MS} />
      </RegistryContext.Provider>,
    );

    const miniLink = screen.getByRole("link", {
      name: /Codex quota forecast: 53% left\. Official reset .+\. Open Limits/,
    });
    await expect.element(miniLink).toBeVisible();
    await expect.element(miniLink.getByText(/Official reset/)).toBeVisible();

    await miniLink.click();
    expect(readUsagePagePreferences()).toEqual({
      metric: "limits",
      windowDays: 30,
      hiddenProviders: ["claude"],
    });
    await expect
      .element(screen.container.querySelector<HTMLElement>('[data-quota-provider="codex"]')!)
      .toHaveClass(/ring-2/);

    const agyMiniLink = screen.getByRole("link", {
      name: /Antigravity quota forecast: 40% left\. Open Limits/,
    });
    await agyMiniLink.click();
    const agyCard = screen.container.querySelector<HTMLElement>('[data-quota-provider="agy"]')!;
    await expect.element(agyCard).toHaveClass(/ring-2/);
    await expect.element(screen.getByText("Additional limits")).toBeVisible();

    await using revisit = await render(
      <RegistryContext.Provider value={registry}>
        <MergedUsageLimits presentations={presentations} now={NOW_MS} />
      </RegistryContext.Provider>,
      { router: false },
    );
    await expect.element(revisit.getByText("Additional limits")).not.toBeInTheDocument();
  });

  it("hides cached budget cards when the session lacks diagnostics:read permission", async () => {
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const presentations = makePresentations([
      makeProvider("claudeAgent", [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 30,
          resetsAt: "2030-06-18T12:00:00.000Z",
        },
      ]),
    ]);
    using stack = new DisposableStack();
    const registry = stack.adopt(
      makeRegistry(presentations, {
        history: AsyncResult.success({ now: NOW_MS / 1000, sources: [] }),
        budgets: AsyncResult.success({
          now: NOW_MS / 1000,
          budgets: [
            {
              id: "gcp",
              label: "Secret GCP Billing",
              currency: "USD",
              periodLabel: "2030-06 (PT)",
              periodStartAt: "2030-06-01T07:00:00Z",
              periodEndAt: "2030-07-01T07:00:00Z",
              checkedAt: CHECKED_AT,
              billingEnabled: true,
              accounts: [{ id: "g1", label: "Private Account", active: true, spent: 24, cap: 130 }],
              points: [{ ts: NOW_MS / 1000, spent: 24 }],
            },
          ],
        }),
        permissions: ["orchestration:read"],
      }),
      (value) => value.dispose(),
    );

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <MergedUsageLimits presentations={presentations} now={NOW_MS} />
      </RegistryContext.Provider>,
      { router: false },
    );

    await expect.element(screen.getByRole("heading", { name: "Claude" })).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: "Secret GCP Billing" }))
      .not.toBeInTheDocument();
  });

  it("scopes ThreadDetailsMiniQuota to routed accounts, omits disabled environments, announces timing, and skips modified-click focus", async () => {
    using _timers = fakeTimers({ now: NOW_MS });
    using _guest = visitGuestPage();
    window.localStorage.clear();
    const disabledEnvId = EnvironmentId.make("env-disabled");
    const hub1Origin = "https://hub-one.example";
    const hub1 = {
      id: UsageLimitSourceId.make("hub-1"),
      kind: "pool" as const,
      label: "Hub 1",
      origin: hub1Origin,
      checkedAt: CHECKED_AT,
      accounts: [
        {
          id: "agy-1",
          driver: ProviderDriverKind.make("antigravity"),
          email: "one@example.com",
          models: ["gemini-2.5-pro"],
          usageLimits: {
            checkedAt: CHECKED_AT,
            windows: [
              {
                id: "gemini-weekly",
                kind: "weekly" as const,
                label: "Gemini · Weekly",
                usedPercent: 25,
                resetsAt: "2030-06-19T12:00:00.000Z",
              },
            ],
          },
        },
        {
          id: "agy-other-model",
          driver: ProviderDriverKind.make("antigravity"),
          email: "other@example.com",
          models: ["gemini-2.5-flash"],
          usageLimits: {
            checkedAt: CHECKED_AT,
            windows: [
              {
                id: "gemini-weekly",
                kind: "weekly" as const,
                label: "Gemini · Weekly",
                usedPercent: 95,
                resetsAt: "2030-06-19T12:00:00.000Z",
              },
            ],
          },
        },
      ],
    };
    const hub2 = {
      id: UsageLimitSourceId.make("hub-2"),
      kind: "pool" as const,
      label: "Hub 2",
      origin: "https://hub-two.example",
      checkedAt: CHECKED_AT,
      accounts: [
        {
          id: "agy-2",
          driver: ProviderDriverKind.make("antigravity"),
          email: "two@example.com",
          usageLimits: {
            checkedAt: CHECKED_AT,
            windows: [
              {
                id: "gemini-weekly",
                kind: "weekly" as const,
                label: "Gemini · Weekly",
                usedPercent: 95,
                resetsAt: "2030-06-19T12:00:00.000Z",
              },
            ],
          },
        },
      ],
    };
    const routedAgyProvider: ServerProvider = {
      ...makeProvider("antigravity", []),
      auth: { status: "authenticated", type: "subscription", endpoint: hub1Origin },
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [],
        unavailable: { reason: "unsupported", message: "Routed through hub" },
      },
    };
    const enabledCodexProvider = makeProvider("codex", [
      {
        id: "secondary",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 40,
        resetsAt: "2030-06-19T12:00:00.000Z",
      },
    ]);
    const presentations = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
      [
        ENV_ID,
        {
          entry: { target: { _tag: "PrimaryConnectionTarget", label: "Local" } },
          connection: { phase: "connected", error: null, traceId: null },
          serverConfig: {
            providers: [routedAgyProvider, enabledCodexProvider],
            usageLimitSources: [hub1, hub2],
            settings: {
              usageLimitSources: {
                [hub1.id]: { enabled: true, kind: "pool" },
                [hub2.id]: { enabled: true, kind: "pool" },
              },
            },
          },
          refusedRouteIds: [],
        } as unknown as EnvironmentPresentationWithProviders,
      ],
    ]);
    const disabledProvider = makeProvider("codex", [
      {
        id: "secondary",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 10,
        resetsAt: "2030-06-19T12:00:00.000Z",
      },
    ]);
    using stack = new DisposableStack();
    const registry = stack.adopt(
      makeRegistry(presentations, {
        history: AsyncResult.success({
          now: NOW_MS / 1000,
          sources: [
            {
              sourceId: hub1.id,
              label: hub1.label,
              truncated: false,
              points: [
                {
                  ts: (NOW_MS - 2 * 3_600_000) / 1000,
                  accounts: [
                    {
                      id: "agy-1",
                      provider: "agy",
                      health: "healthy",
                      disabled: false,
                      windows: {},
                      families: { gemini: { sevenDay: { usedFraction: 0.1 } } },
                    },
                    {
                      id: "agy-other-model",
                      provider: "agy",
                      health: "healthy",
                      disabled: false,
                      windows: {},
                      families: { gemini: { sevenDay: { usedFraction: 0 } } },
                    },
                  ],
                },
                {
                  ts: (NOW_MS - 3_600_000) / 1000,
                  accounts: [
                    {
                      id: "agy-1",
                      provider: "agy",
                      health: "healthy",
                      disabled: false,
                      windows: {},
                      families: { gemini: { sevenDay: { usedFraction: 0.25 } } },
                    },
                    {
                      id: "agy-other-model",
                      provider: "agy",
                      health: "healthy",
                      disabled: false,
                      windows: {},
                      families: { gemini: { sevenDay: { usedFraction: 0.95 } } },
                    },
                  ],
                },
              ],
            },
          ],
        }),
        historySourceIds: [hub1.id],
        budgets: AsyncResult.success({ now: NOW_MS / 1000, budgets: [] }),
        extraProviders: [[disabledEnvId, [disabledProvider]]],
      }),
      (value) => value.dispose(),
    );

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ThreadDetailsMiniQuota
          environmentId={ENV_ID}
          providerInstanceId={routedAgyProvider.instanceId}
          model="gemini-2.5-pro"
          sources={[hub1, hub2]}
          cwd={null}
        />
        <ThreadDetailsMiniQuota
          environmentId={disabledEnvId}
          providerInstanceId={disabledProvider.instanceId}
          model="gpt-5.3-codex"
          sources={[]}
          cwd={null}
        />
      </RegistryContext.Provider>,
    );

    const expectedEmpty = formatForecastWeekdayTime(NOW_MS + 5 * 3_600_000);
    const miniLink = screen.getByRole("link", {
      name: `Antigravity quota forecast: 75% left. Empty ${expectedEmpty}. Open Limits`,
    });
    await expect.element(miniLink).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: /Codex quota forecast/ }))
      .not.toBeInTheDocument();

    const anchor = miniLink.element() as HTMLAnchorElement;
    anchor.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true, button: 0 }),
    );
    await using limitsView = await render(
      <RegistryContext.Provider value={registry}>
        <MergedUsageLimits presentations={presentations} now={NOW_MS} />
      </RegistryContext.Provider>,
      { router: false },
    );
    const agyCard = limitsView.container.querySelector<HTMLElement>('[data-quota-provider="agy"]')!;
    await expect.element(agyCard).not.toHaveClass(/ring-2/);
  });
});
