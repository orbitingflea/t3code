import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ThreadTools } from "../../cli/thread.ts";
import { buildThreadShowViewOutput, threadShowForkFlagError } from "./threadShowCli.ts";

const threadId = ThreadId.make("thread:show-limit");
const projectId = ProjectId.make("project:show-limit");
const runId = RunId.make("run:show-limit-1");

const threadDetail = (itemCount: number): OrchestratorMcpThreadDetail => ({
  threadId,
  projectId,
  title: "Forward limit CLI",
  createdBy: "user",
  creationSource: "web",
  status: "completed",
  latestRunId: runId,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
  runtimeMode: "full-access",
  interactionMode: "default",
  linkedPullRequest: null,
  titleRegeneration: null,
  branch: null,
  worktreePath: null,
  parentThreadId: null,
  relationshipToParent: null,
  runCount: 1,
  itemCount,
  pendingRequestCount: 0,
  archived: false,
  settled: false,
  settledAt: null,
  snoozed: false,
  snoozedUntil: null,
  createdAt: "2026-08-04T12:00:00.000Z",
  updatedAt: "2026-08-04T12:00:10.000Z",
});

const makeTimeline = (count: number): ReadonlyArray<OrchestratorMcpThreadTimelineItem> =>
  Array.from({ length: count }, (_, position) => ({
    position,
    itemId: TurnItemId.make(`item-${position}`),
    visibility: "local",
    sourceThreadId: threadId,
    runId,
    messageId: null,
    type: position % 2 === 0 ? "user_message" : "assistant_message",
    createdBy: position % 2 === 0 ? "user" : "agent",
    creationSource: "web",
    status: "completed",
    title: null,
    text: `entry-${position}`,
    textTruncated: false,
    nextTextOffset: null,
    updatedAt: "2026-08-04T12:00:01.000Z",
    finalized: position !== 1,
  }));

const makeStubTools = (
  timeline: ReadonlyArray<OrchestratorMcpThreadTimelineItem>,
  calls: Array<Readonly<Record<string, unknown>>>,
): ThreadTools => ({
  call: <S extends Schema.Decoder<unknown>>(
    _tool: string,
    args: Readonly<Record<string, unknown>>,
    schema: S,
  ) =>
    Effect.gen(function* () {
      calls.push(args);
      const afterPosition = typeof args.afterPosition === "number" ? args.afterPosition : -1;
      const limit = typeof args.limit === "number" ? args.limit : 100;
      const matching = timeline.filter((item) => item.position > afterPosition);
      const page = matching.slice(0, limit);
      const hasMore = matching.length > page.length;
      const payload: unknown = {
        thread: threadDetail(timeline.length),
        recentRuns: [],
        items: page,
        nextPosition: page.at(-1)?.position ?? null,
        hasMore,
        earlierPosition: null,
      };
      return yield* Schema.decodeUnknownEffect(schema)(payload).pipe(Effect.orDie);
    }),
});

it.effect("paginates forward with --after-position and --limit without skipping early items", () =>
  Effect.gen(function* () {
    const timeline = makeTimeline(5);
    const calls: Array<Readonly<Record<string, unknown>>> = [];
    const tools = makeStubTools(timeline, calls);

    const p1 = yield* buildThreadShowViewOutput(tools, {
      threadId,
      view: Option.some("trace"),
      all: false,
      afterPosition: Option.some(-1),
      limit: Option.some(2),
      itemId: undefined,
      environment: Option.none(),
      messagesLimit: 10,
      resolveError: () => Effect.succeed(null),
    });
    assert.deepStrictEqual(
      p1.items.map((i) => i.position),
      [0, 1],
    );
    assert.strictEqual(p1.items[1]?.finalized, false);
    assert.strictEqual(p1.hasMore, true);

    const p2 = yield* buildThreadShowViewOutput(tools, {
      threadId,
      view: Option.some("trace"),
      all: false,
      afterPosition: Option.some(1),
      limit: Option.some(2),
      itemId: undefined,
      environment: Option.none(),
      messagesLimit: 10,
      resolveError: () => Effect.succeed(null),
    });
    assert.deepStrictEqual(
      p2.items.map((i) => i.position),
      [2, 3],
    );
    assert.strictEqual(p2.hasMore, true);

    const p3 = yield* buildThreadShowViewOutput(tools, {
      threadId,
      view: Option.some("trace"),
      all: false,
      afterPosition: Option.some(3),
      limit: Option.some(2),
      itemId: undefined,
      environment: Option.none(),
      messagesLimit: 10,
      resolveError: () => Effect.succeed(null),
    });
    assert.deepStrictEqual(
      p3.items.map((i) => i.position),
      [4],
    );
    assert.strictEqual(p3.hasMore, false);
    assert.strictEqual(calls.length, 3);
  }),
);

it.effect(
  "caps multi-page forward reads at --limit and preserves uncapped reads when omitted",
  () =>
    Effect.gen(function* () {
      const timeline = makeTimeline(230);
      const cappedCalls: Array<Readonly<Record<string, unknown>>> = [];
      const capped = yield* buildThreadShowViewOutput(makeStubTools(timeline, cappedCalls), {
        threadId,
        view: Option.some("trace"),
        all: false,
        afterPosition: Option.some(-1),
        limit: Option.some(150),
        itemId: undefined,
        environment: Option.none(),
        messagesLimit: 10,
        resolveError: () => Effect.succeed(null),
      });
      assert.strictEqual(capped.items.length, 150);
      assert.strictEqual(capped.items[0]?.position, 0);
      assert.strictEqual(capped.items.at(-1)?.position, 149);
      assert.strictEqual(capped.hasMore, true);
      assert.deepStrictEqual(
        cappedCalls.map((c) => c.limit),
        [100, 50],
      );

      const uncappedCalls: Array<Readonly<Record<string, unknown>>> = [];
      const uncapped = yield* buildThreadShowViewOutput(makeStubTools(timeline, uncappedCalls), {
        threadId,
        view: Option.some("trace"),
        all: false,
        afterPosition: Option.some(-1),
        limit: Option.none(),
        itemId: undefined,
        environment: Option.none(),
        messagesLimit: 10,
        resolveError: () => Effect.succeed(null),
      });
      assert.strictEqual(uncapped.items.length, 230);
      assert.strictEqual(uncapped.hasMore, false);
      assert.strictEqual(uncappedCalls.length, 3);
    }),
);

it("validates --limit flag combinations cleanly", () => {
  assert.strictEqual(
    threadShowForkFlagError({
      all: false,
      afterPosition: Option.none(),
      limit: Option.some(50),
      itemId: undefined,
    }),
    "--limit requires --after-position.",
  );
  assert.strictEqual(
    threadShowForkFlagError({
      all: true,
      afterPosition: Option.some(-1),
      limit: Option.some(50),
      itemId: undefined,
    }),
    "--limit cannot be combined with --all or --item-id.",
  );
  assert.strictEqual(
    threadShowForkFlagError({
      all: false,
      afterPosition: Option.none(),
      limit: Option.some(50),
      itemId: "item-1",
    }),
    "--limit cannot be combined with --all or --item-id.",
  );
  assert.strictEqual(
    threadShowForkFlagError({
      all: false,
      afterPosition: Option.some(-1),
      limit: Option.some(50),
      itemId: undefined,
    }),
    null,
  );
});
