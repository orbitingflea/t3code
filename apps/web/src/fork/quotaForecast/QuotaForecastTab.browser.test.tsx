import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentPresentationWithProviders } from "@t3tools/client-runtime/state/presentation";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { environmentPresentations } from "../../state/presentation";
import { QuotaForecastTab } from "./QuotaForecastTab";

const NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");
const CHECKED_AT = "2026-12-20T11:59:00.000Z";
const ENV_ID = EnvironmentId.make("env-1");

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

function makeRegistry(providers: ReadonlyArray<ServerProvider>) {
  const presentation = {
    entry: { target: { _tag: "PrimaryConnectionTarget", label: "Local" } },
    connection: { phase: "connected" },
    serverConfig: { providers, usageLimitSources: [] },
    refusedRouteIds: [],
  } as unknown as EnvironmentPresentationWithProviders;

  const presentations = new Map<EnvironmentId, EnvironmentPresentationWithProviders>([
    [ENV_ID, presentation],
  ]);
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(environmentPresentations.presentationsWithProvidersAtom, presentations),
    ],
  });
  registry.mount(environmentPresentations.presentationsWithProvidersAtom);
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
