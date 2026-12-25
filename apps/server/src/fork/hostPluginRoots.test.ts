import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { resolveCodexSkillRoot } from "./codexSkillRoot.ts";

it("gives Claude the plugin configured by the host", () => {
  const options = makeClaudeQueryOptions({
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-6",
    },
    nativeThreadId: "native-thread-plugin",
    resume: false,
    cwd: "/workspace",
    environment: { T3CODE_CLAUDE_PLUGIN_ROOT: " /path/to/whiteboard " },
  });
  assert.deepEqual(options.plugins, [{ type: "local", path: "/path/to/whiteboard" }]);
});

it("reads the Codex skill root configured by the host", () => {
  assert.equal(resolveCodexSkillRoot({ T3CODE_CODEX_SKILL_ROOT: " /skills " }), "/skills");
  assert.isUndefined(resolveCodexSkillRoot({ T3CODE_CODEX_SKILL_ROOT: "   " }));
});
