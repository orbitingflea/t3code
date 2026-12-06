import {
  CHAT_THREAD_TAG,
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
}): OrchestrationV2AppThread =>
  ({
    id: input.id,
    tags: input.tags ?? [],
    lineage: {
      relationshipToParent: input.relationshipToParent ?? null,
    },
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

it.effect("skips projection lookup when configureMcp is false", () =>
  Effect.gen(function* () {
    let lookups = 0;
    const seen: Array<ChatMcpAttrs | undefined> = [];
    const preparer = makeChatMcpSessionPreparer({
      configureMcp: false,
      projectionStore: {
        getThread: () =>
          Effect.sync(() => {
            lookups += 1;
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new ProjectionStoreThreadNotFoundError({ threadId: attachTarget.threadId }),
              ),
            ),
          ),
      },
      prepareMcpSession: (_threadId, _providerInstanceId, chatMcp) =>
        Effect.sync(() => {
          seen.push(chatMcp);
          return { mcpCredentialId: undefined, issued: false };
        }),
      withActivityError: (_providerSessionId, effect) => effect,
      ProviderSessionOpenError: TestOpenError,
    });

    const attachResult = yield* preparer.prepareForAttach(attachTarget);
    const openResult = yield* preparer.prepareForOpen(openTarget);
    assert.deepEqual(attachResult, { mcpCredentialId: undefined, issued: false });
    assert.deepEqual(openResult, { mcpCredentialId: undefined, issued: false });
    assert.strictEqual(lookups, 0);
    assert.deepEqual(seen, [undefined, undefined]);
  }),
);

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
    ]);
    const seen: Array<{ readonly threadId: ThreadId; readonly chatMcp: ChatMcpAttrs | undefined }> =
      [];
    const preparer = makeChatMcpSessionPreparer({
      configureMcp: true,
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
      configureMcp: true,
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
