import { assert, describe, it } from "@effect/vitest";

import { buildRuntimeInstructions } from "../runtimeInstructions.ts";
import { chatModeInstructions } from "./chatModePrompt.ts";

describe("chatModeInstructions", () => {
  it("returns empty text for Classic threads and leaves buildRuntimeInstructions byte-identical", () => {
    assert.equal(chatModeInstructions(undefined), "");
    assert.equal(chatModeInstructions(false), "");

    const baseline = buildRuntimeInstructions({ harness: "Codex", model: "gpt-5" });
    assert.equal(
      buildRuntimeInstructions({
        harness: "Codex",
        model: "gpt-5",
        chatMode: false,
        runtimePolicy: { cwd: "/work/app", chatMode: false },
      }),
      baseline,
    );
  });

  it("appends <t3_chat_mode> instructions when chatMode is true directly or via runtimePolicy", () => {
    const direct = buildRuntimeInstructions({
      harness: "Codex",
      model: "gpt-5",
      chatMode: true,
    });
    const viaPolicy = buildRuntimeInstructions({
      harness: "Antigravity",
      model: "gemini-4-neon",
      runtimePolicy: { cwd: "/work/app", chatMode: true },
    });

    for (const instructions of [direct, viaPolicy]) {
      assert.include(instructions, "<t3_chat_mode>");
      assert.include(instructions, "</t3_chat_mode>");
      assert.include(instructions, "chat_reply");
      assert.include(instructions, "after");
      assert.include(instructions, "t3_chat_msg_id");
      assert.include(instructions, "paths");
      assert.include(instructions, "chat_reply_edit");
      assert.include(instructions, "omit `id`");
      assert.include(instructions, "After the user's latest message");
      assert.include(instructions, "Fix older replies in place too.");
      assert.include(instructions, "End your turn with no text when done.");
    }

    const chatBlock = chatModeInstructions(true);
    assert.notMatch(chatBlock, /\bnotif(?:y|ication)\b/i);
    assert.notMatch(chatBlock, /follow the edit/i);
  });
});
