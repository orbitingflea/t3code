import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { nonSubagentThreadsOnly, refuseSendToUserForSubagent } from "./subagentSendToUserGuard.ts";

const makeScope = (subagent: boolean): McpInvocationContext.McpThreadInvocationScope => ({
  environmentId: EnvironmentId.make("env:test"),
  requestNamespace: "test-ns",
  thread: {
    threadId: ThreadId.make("thread:test"),
    providerSessionId: "session:test",
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...(subagent ? { subagent: true } : {}),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

describe("subagentSendToUserGuard", () => {
  it.effect("allows top-level threads and blocks delegated subagent threads", () =>
    Effect.gen(function* () {
      const topLevelAllowed = yield* Effect.sync(() => nonSubagentThreadsOnly()).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, makeScope(false)),
      );
      assert.isTrue(topLevelAllowed);

      const subagentAllowed = yield* Effect.sync(() => nonSubagentThreadsOnly()).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, makeScope(true)),
      );
      assert.isFalse(subagentAllowed);

      const topLevelRefusal = yield* Effect.exit(
        refuseSendToUserForSubagent().pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, makeScope(false)),
        ),
      );
      assert.strictEqual(topLevelRefusal._tag, "Success");

      const subagentRefusal = yield* Effect.flip(
        refuseSendToUserForSubagent().pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, makeScope(true)),
        ),
      );
      assert.include(subagentRefusal.message, "`send_to_user`");

      const voiceRefusal = yield* Effect.flip(
        refuseSendToUserForSubagent("voice_speak").pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, makeScope(true)),
        ),
      );
      assert.include(voiceRefusal.message, "`voice_speak`");
    }),
  );
});
