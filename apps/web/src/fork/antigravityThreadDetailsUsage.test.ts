import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadDetailsLimits } from "~/components/chat/ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const antigravity = ProviderDriverKind.make("antigravity");
const claude = ProviderDriverKind.make("claudeAgent");
const agInstanceId = ProviderInstanceId.make("antigravity");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");

function antigravityProvider(usageLimits?: ServerProvider["usageLimits"]): ServerProvider {
  return {
    instanceId: agInstanceId,
    driver: antigravity,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...(usageLimits === undefined ? {} : { usageLimits }),
  };
}

function hubSource(): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy",
    label: "Hub",
    origin: "http://127.0.0.1:8317",
    checkedAt,
    accounts: [
      {
        id: "ag-1.json",
        driver: antigravity,
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini · 5-hour",
              usedPercent: 25,
              resetsAt: "2026-10-30T15:00:00.000Z",
            },
            {
              id: "3p-5h",
              kind: "session",
              label: "Claude & GPT (shared) · 5-hour",
              usedPercent: 40,
              resetsAt: "2026-10-30T15:00:00.000Z",
            },
          ],
        },
      },
      {
        id: "claude-1.json",
        driver: claude,
        models: ["claude-opus-5-5"],
        usageLimits: {
          checkedAt,
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 10,
              resetsAt: "2026-10-30T15:00:00.000Z",
            },
          ],
        },
      },
    ],
  };
}

describe("resolveThreadDetailsLimits for Antigravity without local usageLimits", () => {
  it("falls back to Antigravity hub pool limits filtered by model family without pulling other drivers", () => {
    const resolved = resolveThreadDetailsLimits(
      agInstanceId,
      "claude-opus-5-5",
      [antigravityProvider()],
      [hubSource()],
      now,
    );
    expect(resolved?.kind).toBe("pool");
    if (resolved?.kind !== "pool") return;
    expect(
      resolved.windows.map((window) => ({ id: window.id, left: window.remainingPercent })),
    ).toEqual([{ id: "3p-5h", left: 60 }]);
  });

  it("returns null for a direct non-Antigravity instance without local usageLimits", () => {
    const directClaude: ServerProvider = {
      instanceId: claudeInstanceId,
      driver: claude,
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
    };
    expect(
      resolveThreadDetailsLimits(
        claudeInstanceId,
        "claude-opus-5-5",
        [directClaude],
        [hubSource()],
        now,
      ),
    ).toBeNull();
  });
});
