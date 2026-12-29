import { describe, expect, it } from "vite-plus/test";

import {
  isDefaultThreadDetailsVisibility,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "../../components/chat/threadDetailsItems";

const itemById = (id: (typeof THREAD_DETAILS_ITEMS)[number]["id"]) =>
  THREAD_DETAILS_ITEMS.find((item) => item.id === id)!;

describe("fork thread details default visibility", () => {
  it("hides branch, gitActions, and changes while showing machineLoad by default", () => {
    const defaults = resolveThreadDetailsVisibility({
      threadDetailsItems: {},
      threadDetailsUsageEnabled: false,
    });

    expect(defaults).toEqual({
      environment: true,
      openIn: true,
      scripts: false,
      quickOpen: true,
      branch: false,
      gitActions: false,
      repositories: true,
      changes: false,
      servers: true,
      automations: true,
      lineage: true,
      sideChats: true,
      tasks: false,
      usage: false,
      context: false,
      workspace: true,
      machineLoad: true,
      quotaForecast: true,
    });
    expect(isDefaultThreadDetailsVisibility(defaults)).toBe(true);
  });

  it("preserves explicit user overrides and only stores deltas from fork defaults", () => {
    const base = { threadDetailsItems: {}, threadDetailsUsageEnabled: false };

    const overridden = resolveThreadDetailsVisibility({
      threadDetailsItems: {
        branch: true,
        gitActions: true,
        changes: true,
        machineLoad: false,
      },
      threadDetailsUsageEnabled: false,
    });
    expect(overridden.branch).toBe(true);
    expect(overridden.gitActions).toBe(true);
    expect(overridden.changes).toBe(true);
    expect(overridden.machineLoad).toBe(false);
    expect(isDefaultThreadDetailsVisibility(overridden)).toBe(false);

    expect(setThreadDetailsItem(base, itemById("branch"), true)).toEqual({ branch: true });
    expect(
      setThreadDetailsItem(
        { threadDetailsItems: { branch: true }, threadDetailsUsageEnabled: false },
        itemById("branch"),
        false,
      ),
    ).toEqual({});

    expect(setThreadDetailsItem(base, itemById("gitActions"), true)).toEqual({
      gitActions: true,
      repositories: true,
    });
    expect(
      setThreadDetailsItem(
        {
          threadDetailsItems: { gitActions: true, repositories: true },
          threadDetailsUsageEnabled: false,
        },
        itemById("gitActions"),
        false,
      ),
    ).toEqual({ repositories: true });

    expect(setThreadDetailsItem(base, itemById("machineLoad"), false)).toEqual({
      machineLoad: false,
    });
    expect(
      setThreadDetailsItem(
        { threadDetailsItems: { machineLoad: false }, threadDetailsUsageEnabled: false },
        itemById("machineLoad"),
        true,
      ),
    ).toEqual({});
  });

  it("treats stored overrides matching the fork defaults as default visibility", () => {
    const matchingStored = resolveThreadDetailsVisibility({
      threadDetailsItems: {
        branch: false,
        gitActions: false,
        repositories: true,
        changes: false,
        machineLoad: true,
      },
      threadDetailsUsageEnabled: false,
    });
    expect(isDefaultThreadDetailsVisibility(matchingStored)).toBe(true);
  });
});
