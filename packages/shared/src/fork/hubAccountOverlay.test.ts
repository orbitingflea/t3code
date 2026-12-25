import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import { collectLimitAccounts, collectLimitPools } from "../usageLimits.ts";
import { collectLimitNotices } from "../usageLimitsCopy.ts";

const checkedAt = "2026-09-03T11:00:00.000Z";
const later = "2026-09-03T11:30:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: codex,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const source = {
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy" as const,
  label: "hub",
  checkedAt,
};

const laptop = { entry: { target: { label: "Laptop" } } };

describe("hub account overlay", () => {
  it("names hub accounts by their label over the native instance name, else as upstream", () => {
    const hubAccount = (id: string, driver: typeof claude, email: string, label?: string) => ({
      id,
      driver,
      email,
      ...(label ? { label } : {}),
      ...(driver === codex ? { workspaceId: "ws" } : {}),
      usageLimits: { checkedAt, windows: [window] },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [
              provider({
                driver: claude,
                instanceId: ProviderInstanceId.make("claudeAgent"),
                displayName: "Claude",
                auth: { status: "authenticated", email: "a@example.com" },
                usageLimits: { checkedAt, windows: [window] },
              }),
              provider({
                displayName: "Codex",
                auth: { status: "authenticated", email: "a@example.com", workspaceId: "ws" },
                usageLimits: { checkedAt, windows: [window] },
              }),
            ],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  hubAccount("work", claude, "a@example.com", "Work"),
                  hubAccount("team", claude, "b@example.com", "Team"),
                  hubAccount("work", codex, "a@example.com"),
                  hubAccount("claude-c@example.com.json", claude, "c@example.com"),
                  hubAccount("personal", claude, "d@example.com"),
                  hubAccount("named", claude, "e@example.com", "Claude"),
                ],
              },
              {
                ...source,
                id: UsageLimitSourceId.make("hub-2"),
                accounts: [hubAccount("named", claude, "e@example.com")],
              },
            ],
          },
        },
      ],
    ]);
    expect(
      collectLimitAccounts(input).map((account) => [account.driver, account.displayName]),
    ).toEqual([
      ["claudeAgent", "Work"],
      ["codex", null],
      ["claudeAgent", "Team"],
      ["claudeAgent", null],
      ["claudeAgent", null],
      ["claudeAgent", "Claude"],
    ]);
  });

  it("lets a later hub label override an earlier label or a custom native name", () => {
    const hubAccount = (id: string, email: string, label?: string) => ({
      id,
      driver: claude,
      email,
      ...(label ? { label } : {}),
      usageLimits: { checkedAt, windows: [window] },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [
              provider({
                driver: claude,
                instanceId: ProviderInstanceId.make("claudeAgent"),
                displayName: "Custom Native",
                auth: { status: "authenticated", email: "a@example.com" },
                usageLimits: { checkedAt, windows: [window] },
              }),
            ],
            usageLimitSources: [
              {
                ...source,
                accounts: [hubAccount("first", "a@example.com", "First")],
              },
              {
                ...source,
                id: UsageLimitSourceId.make("hub-2"),
                accounts: [hubAccount("second", "a@example.com", "Second")],
              },
              {
                ...source,
                id: UsageLimitSourceId.make("hub-3"),
                accounts: [hubAccount("third", "a@example.com")],
              },
            ],
          },
        },
      ],
    ]);
    expect(collectLimitAccounts(input).map((account) => account.displayName)).toEqual(["Second"]);
  });

  it("names a failed hub account's notice by its label, as its row", () => {
    const failed = (id: string, workspaceId: string, label: string) => ({
      id,
      driver: codex,
      email: "a@example.com",
      label,
      workspaceId,
      usageLimits: {
        checkedAt,
        windows: [],
        unavailable: { reason: "probeFailed" as const, message: "HTTP 429." },
      },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                ...source,
                accounts: [failed("work", "ws-1", "Work"), failed("home", "ws-2", "Home")],
              },
            ],
          },
        },
      ],
    ]);
    expect(collectLimitNotices(input)).toEqual(["hub · Work: HTTP 429.", "hub · Home: HTTP 429."]);
  });

  it.each([
    ["a fresher report", { checkedAt: later, windows: [window] }],
    ["a failed read", { checkedAt: later, windows: [], unavailable: { reason: "probeFailed" } }],
  ] as const)("weighs an account by %s from another hub", (_, usageLimits) => {
    const account = { driver: claude, email: "a@example.com" };
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    ...account,
                    id: "first",
                    quotaWeights: { fiveHour: 5, sevenDay: 1 },
                    usageLimits: { checkedAt, windows: [window] },
                  },
                ],
              },
              {
                ...source,
                id: UsageLimitSourceId.make("pool"),
                accounts: [
                  { ...account, id: "second", quotaWeights: { sevenDay: 2.9 }, usageLimits },
                ],
              },
            ],
          },
        },
      ],
    ]);
    expect(collectLimitAccounts(input).map((row) => row.quotaWeights)).toEqual([
      { fiveHour: 5, sevenDay: 2.9 },
    ]);
  });

  it("orders accounts by weekly reset, then by the first window for accounts without one", () => {
    const account = (id: string, sessionReset: string, weeklyReset?: string) => ({
      id,
      driver: claude,
      email: `${id}@example.com`,
      usageLimits: {
        checkedAt,
        windows: [
          { ...window, resetsAt: sessionReset },
          ...(weeklyReset
            ? [
                {
                  ...window,
                  id: "seven_day",
                  kind: "weekly" as const,
                  usedPercent: 20,
                  resetsAt: weeklyReset,
                },
              ]
            : []),
        ],
      },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  account("late-week", "2026-09-03T12:30:00.000Z", "2026-09-08T12:00:00.000Z"),
                  account("no-week-late", "2026-09-03T16:00:00.000Z"),
                  account("early-week", "2026-09-03T15:00:00.000Z", "2026-09-04T12:00:00.000Z"),
                  account("no-week-early", "2026-09-03T13:00:00.000Z"),
                ],
              },
            ],
          },
        },
      ],
    ]);
    const [pool] = collectLimitPools(collectLimitAccounts(input), Date.parse(checkedAt));
    expect(pool?.accounts.map((account) => account.email)).toEqual([
      "early-week@example.com",
      "late-week@example.com",
      "no-week-early@example.com",
      "no-week-late@example.com",
    ]);
  });
});
