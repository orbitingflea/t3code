import {
  CHAT_THREAD_TAG,
  EnvironmentId,
  type OrchestrationV2AppThread,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { ProjectionStoreThreadNotFoundError } from "../../orchestration-v2/ProjectionStore.ts";
import { makeChatMcpSessionPreparer, type ChatMcpAttrs } from "./ChatMcpSession.ts";

class TestOpenError {
  readonly args: {
    readonly instanceId: ProviderInstanceId;
    readonly providerSessionId: ProviderSessionId;
    readonly cause: unknown;
  };
  constructor(args: {
    readonly instanceId: ProviderInstanceId;
    readonly providerSessionId: ProviderSessionId;
    readonly cause: unknown;
  }) {
    this.args = args;
  }
}

const makeThread = (input: {
  readonly id: ThreadId;
  readonly tags?: ReadonlyArray<string>;
  readonly relationshipToParent?: "subagent" | null;
  readonly delegatedFrom?: OrchestrationV2AppThread["delegatedFrom"];
}): OrchestrationV2AppThread =>
  ({
    id: input.id,
    tags: input.tags ?? [],
    lineage: {
      relationshipToParent: input.relationshipToParent ?? null,
    },
    ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
  }) as unknown as OrchestrationV2AppThread;

const attachTarget = {
  providerSessionId: ProviderSessionId.make("ps:chat-mcp"),
  threadId: ThreadId.make("thread:chat-mcp"),
  providerInstanceId: ProviderInstanceId.make("antigravity"),
};

const openTarget = {
  providerSessionId: attachTarget.providerSessionId,
  threadId: attachTarget.threadId,
  modelSelection: { instanceId: attachTarget.providerInstanceId },
};

it.effect("forwards subagent and chatThread attributes from projectionStore.getThread", () =>
  Effect.gen(function* () {
    const threads = new Map<ThreadId, OrchestrationV2AppThread>([
      [
        ThreadId.make("thread:chat"),
        makeThread({ id: ThreadId.make("thread:chat"), tags: [CHAT_THREAD_TAG] }),
      ],
      [ThreadId.make("thread:classic"), makeThread({ id: ThreadId.make("thread:classic") })],
      [
        ThreadId.make("thread:subagent"),
        makeThread({
          id: ThreadId.make("thread:subagent"),
          relationshipToParent: "subagent",
        }),
      ],
      [
        ThreadId.make("thread:remote-subagent"),
        makeThread({
          id: ThreadId.make("thread:remote-subagent"),
          delegatedFrom: {
            environmentId: EnvironmentId.make("env-remote"),
            threadId: ThreadId.make("thread:remote-parent"),
            title: "Remote parent",
          },
        }),
      ],
    ]);
    const seen: Array<{ readonly threadId: ThreadId; readonly chatMcp: ChatMcpAttrs | undefined }> =
      [];
    const preparer = makeChatMcpSessionPreparer({
      projectionStore: {
        getThread: (threadId) => {
          const thread = threads.get(threadId);
          return thread
            ? Effect.succeed(thread)
            : Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }));
        },
      },
      prepareMcpSession: (threadId, _providerInstanceId, chatMcp) =>
        Effect.sync(() => {
          seen.push({ threadId, chatMcp });
          return { mcpCredentialId: `cred:${threadId}`, issued: true };
        }),
      withActivityError: (_providerSessionId, effect) => effect,
      ProviderSessionOpenError: TestOpenError,
    });

    yield* preparer.prepareForOpen({ ...openTarget, threadId: ThreadId.make("thread:chat") });
    yield* preparer.prepareForAttach({
      ...attachTarget,
      threadId: ThreadId.make("thread:classic"),
    });
    yield* preparer.prepareForOpen({ ...openTarget, threadId: ThreadId.make("thread:subagent") });
    yield* preparer.prepareForOpen({
      ...openTarget,
      threadId: ThreadId.make("thread:remote-subagent"),
    });

    assert.deepEqual(seen, [
      {
        threadId: ThreadId.make("thread:chat"),
        chatMcp: { subagent: false, chatThread: true },
      },
      {
        threadId: ThreadId.make("thread:classic"),
        chatMcp: { subagent: false, chatThread: false },
      },
      {
        threadId: ThreadId.make("thread:subagent"),
        chatMcp: { subagent: true, chatThread: false },
      },
      {
        threadId: ThreadId.make("thread:remote-subagent"),
        chatMcp: { subagent: true, chatThread: false },
      },
    ]);
  }),
);

it.effect("fails closed and maps projection lookup errors for attach and open", () =>
  Effect.gen(function* () {
    let prepareCalls = 0;
    const lookupError = new ProjectionStoreThreadNotFoundError({
      threadId: attachTarget.threadId,
    });
    const preparer = makeChatMcpSessionPreparer({
      projectionStore: {
        getThread: () => Effect.fail(lookupError),
      },
      prepareMcpSession: () =>
        Effect.sync(() => {
          prepareCalls += 1;
          return { mcpCredentialId: "should-not-issue", issued: true };
        }),
      withActivityError: (providerSessionId, effect) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.fail({ kind: "attach" as const, providerSessionId, cause }),
          ),
        ),
      ProviderSessionOpenError: TestOpenError,
    });

    const attachExit = yield* Effect.exit(preparer.prepareForAttach(attachTarget));
    assert.isTrue(Exit.isFailure(attachExit));
    if (Exit.isFailure(attachExit)) {
      const failure = Cause.squash(attachExit.cause) as {
        readonly kind: string;
        readonly providerSessionId: ProviderSessionId;
        readonly cause: Cause.Cause<unknown>;
      };
      assert.strictEqual(failure.kind, "attach");
      assert.strictEqual(failure.providerSessionId, attachTarget.providerSessionId);
      assert.strictEqual(Cause.squash(failure.cause), lookupError);
    }

    const openExit = yield* Effect.exit(preparer.prepareForOpen(openTarget));
    assert.isTrue(Exit.isFailure(openExit));
    if (Exit.isFailure(openExit)) {
      const failure = Cause.squash(openExit.cause);
      assert.instanceOf(failure, TestOpenError);
      assert.strictEqual(failure.args.providerSessionId, openTarget.providerSessionId);
      assert.strictEqual(failure.args.instanceId, openTarget.modelSelection.instanceId);
      assert.strictEqual(failure.args.cause, lookupError);
    }

    assert.strictEqual(prepareCalls, 0);
  }),
);
