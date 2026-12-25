import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

describe("launch hook test setup", () => {
  it("strips inherited host launch-hook env vars on test bootstrap", async () => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("T3CODE_TEST_KEEP_PROVIDER_ENV", "");
    vi.stubEnv("T3CODE_LAUNCH_HOOK", "/usr/local/bin/live-hook");
    vi.stubEnv("AGENT_LAUNCH_HOOK", "/usr/local/bin/live-hook");
    vi.stubEnv("AGENTKIT_LAUNCH_HOOK", "/usr/local/bin/live-hook");
    vi.stubEnv("ANYAGENT_LAUNCH_HOOK", "/usr/local/bin/live-hook");
    vi.stubEnv("LAUNCH_HOOK", "/usr/local/bin/live-hook");
    vi.stubEnv("agent_launch_hook", "/usr/local/bin/live-hook");
    vi.stubEnv("AGENT_LAUNCH_HOOK_SOCKET", "/tmp/live.sock");
    vi.stubEnv("UNRELATED_TEST_VAR", "keep");

    vi.resetModules();
    await import("../testing/providerEnv.ts");

    expect(process.env).not.toHaveProperty("T3CODE_LAUNCH_HOOK");
    expect(process.env).not.toHaveProperty("AGENT_LAUNCH_HOOK");
    expect(process.env).not.toHaveProperty("AGENTKIT_LAUNCH_HOOK");
    expect(process.env).not.toHaveProperty("ANYAGENT_LAUNCH_HOOK");
    expect(process.env).not.toHaveProperty("LAUNCH_HOOK");
    expect(process.env).not.toHaveProperty("agent_launch_hook");
    expect(process.env).not.toHaveProperty("AGENT_LAUNCH_HOOK_SOCKET");
    expect(process.env.UNRELATED_TEST_VAR).toBe("keep");
  });

  it("still strips launch-hook env vars when T3CODE_TEST_KEEP_PROVIDER_ENV=1", async () => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("T3CODE_TEST_KEEP_PROVIDER_ENV", "1");
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    vi.stubEnv("T3CODE_LAUNCH_HOOK", "/usr/local/bin/live-hook");
    vi.stubEnv("AGENT_LAUNCH_HOOK", "/usr/local/bin/live-hook");
    vi.stubEnv("AGENTKIT_LAUNCH_HOOK", "/usr/local/bin/live-hook");
    vi.stubEnv("ANYAGENT_LAUNCH_HOOK", "/usr/local/bin/live-hook");

    vi.resetModules();
    await import("../testing/providerEnv.ts");

    expect(process.env.ANTHROPIC_API_KEY).toBe("test-key");
    expect(process.env).not.toHaveProperty("T3CODE_LAUNCH_HOOK");
    expect(process.env).not.toHaveProperty("AGENT_LAUNCH_HOOK");
    expect(process.env).not.toHaveProperty("AGENTKIT_LAUNCH_HOOK");
    expect(process.env).not.toHaveProperty("ANYAGENT_LAUNCH_HOOK");
  });
});
