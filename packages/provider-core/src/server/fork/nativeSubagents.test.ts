import { assert, describe, it } from "@effect/vitest";

import {
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationInstructions,
  t3OrchestrationSections,
} from "../orchestrationInstructions.ts";
import {
  NO_NATIVE_SUBAGENT_TOOL_LINE,
  UNUSED_NATIVE_SUBAGENT_TOOLS_LINE,
} from "./nativeSubagents.ts";

const NATIVE_FIRST = "use your native tool for a child on your provider";
// Codex truncates a section over this many bytes.
const SECTION_MAX_BYTES = 4_000;

describe("orchestration instructions per provider", () => {
  it.each([
    ["claudeAgent", NO_NATIVE_SUBAGENT_TOOL_LINE],
    ["codex", NO_NATIVE_SUBAGENT_TOOL_LINE],
    ["antigravity", UNUSED_NATIVE_SUBAGENT_TOOLS_LINE],
  ])(
    "send every subagent of %s to delegate_task and name no native subagent tool",
    (provider, line) => {
      const sections = t3OrchestrationSections(provider);
      const text = sections.join("\n\n");
      assert.include(text, line);
      for (const native of [NATIVE_FIRST, "`Agent`", "spawn_agent", "run_in_background"]) {
        assert.notInclude(text, native);
      }
      assert.deepEqual(
        sections.map((section) => section.split("\n").length),
        t3CodeOrchestrationSections().map((section) => section.split("\n").length),
      );
      for (const section of sections) {
        assert.isAtMost(new TextEncoder().encode(section).length, SECTION_MAX_BYTES);
      }
    },
  );

  it.each(["cursor", undefined])("keep the native-first text for %s", (provider) => {
    assert.deepEqual(t3OrchestrationSections(provider), t3CodeOrchestrationSections());
    assert.include(t3OrchestrationInstructions(provider), NATIVE_FIRST);
  });

  it("keep upstream's delegate line where a session offers no native subagents", () => {
    assert.deepEqual(t3OrchestrationSections("codex", false), t3CodeOrchestrationSections(false));
    assert.notInclude(t3OrchestrationSections("codex", false).join("\n"), "spawn_agent");
  });

  it("reach an ACP agent in the text of its own provider", () => {
    const prompt = (provider: string) =>
      t3AcpPromptWithInstructions({
        prompt: "Review the diff.",
        state: {
          interactionMode: "default",
          hasT3Mcp: true,
          hasDeviceTools: false,
          hasBrowserTools: false,
        },
        provider,
      });
    assert.include(prompt("antigravity"), UNUSED_NATIVE_SUBAGENT_TOOLS_LINE);
    assert.notInclude(prompt("antigravity"), "has no native subagent tool");
    assert.notInclude(prompt("antigravity"), NATIVE_FIRST);
    assert.include(prompt("grok"), NATIVE_FIRST);
  });
});
