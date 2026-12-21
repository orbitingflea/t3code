import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadReadInput,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { threadShowForkFlagError } from "./sessionViewCli.ts";
import { readSessionView, type SessionViewThreadReader } from "./sessionViewReader.ts";

const threadId = ThreadId.make("thread:show-limit");
const projectId = ProjectId.make("project:show-limit");
const runId = RunId.make("run:show-limit-1");

const threadDetail = (
  itemCount: number,
  overrides: Partial<OrchestratorMcpThreadDetail> = {},
): OrchestratorMcpThreadDetail => ({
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
  ...overrides,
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

const makeForwardReader = (
  timeline: ReadonlyArray<OrchestratorMcpThreadTimelineItem>,
  calls: Array<OrchestratorMcpThreadReadInput>,
): SessionViewThreadReader => {
  return (input) => {
    calls.push(input);
    const afterPosition = input.afterPosition ?? -1;
    const limit = input.limit ?? 100;
    const matching = timeline.filter((item) => item.position > afterPosition);
    const page = matching.slice(0, limit);
    return Effect.succeed({
      thread: threadDetail(timeline.length),
      recentRuns: [],
      items: page,
      nextPosition: page.at(-1)?.position ?? null,
      hasMore: matching.length > page.length,
      earlierPosition: null,
    });
  };
};

it.effect("paginates forward with afterPosition and limit without skipping early items", () =>
  Effect.gen(function* () {
    const timeline = makeTimeline(5);
    const calls: Array<OrchestratorMcpThreadReadInput> = [];
    const reader = makeForwardReader(timeline, calls);

    const p1 = yield* readSessionView(reader, {
      threadId,
      view: "trace",
      afterPosition: -1,
      limit: 2,
    });
    assert.deepStrictEqual(
      p1.items.map((i) => i.position),
      [0, 1],
    );
    assert.strictEqual(p1.items[1]?.finalized, false);
    assert.strictEqual(p1.hasMore, true);

    const p2 = yield* readSessionView(reader, {
      threadId,
      view: "trace",
      afterPosition: 1,
      limit: 2,
    });
    assert.deepStrictEqual(
      p2.items.map((i) => i.position),
      [2, 3],
    );
    assert.strictEqual(p2.hasMore, true);

    const p3 = yield* readSessionView(reader, {
      threadId,
      view: "trace",
      afterPosition: 3,
      limit: 2,
    });
    assert.deepStrictEqual(
      p3.items.map((i) => i.position),
      [4],
    );
    assert.strictEqual(p3.hasMore, false);
    assert.strictEqual(calls.length, 3);
  }),
);

it.effect("caps multi-page forward reads at limit and preserves uncapped reads when omitted", () =>
  Effect.gen(function* () {
    const timeline = makeTimeline(230);
    const cappedCalls: Array<OrchestratorMcpThreadReadInput> = [];
    const capped = yield* readSessionView(makeForwardReader(timeline, cappedCalls), {
      threadId,
      view: "trace",
      afterPosition: -1,
      limit: 150,
    });
    assert.strictEqual(capped.items.length, 150);
    assert.strictEqual(capped.items[0]?.position, 0);
    assert.strictEqual(capped.items.at(-1)?.position, 149);
    assert.strictEqual(capped.hasMore, true);
    assert.deepStrictEqual(
      cappedCalls.map((c) => c.limit),
      [100, 50],
    );

    const uncappedCalls: Array<OrchestratorMcpThreadReadInput> = [];
    const uncapped = yield* readSessionView(makeForwardReader(timeline, uncappedCalls), {
      threadId,
      view: "trace",
      afterPosition: -1,
    });
    assert.strictEqual(uncapped.items.length, 230);
    assert.strictEqual(uncapped.hasMore, false);
    assert.strictEqual(uncappedCalls.length, 3);
  }),
);

it.effect("resolves the latest run error across activity pages with environment forwarding", () =>
  Effect.gen(function* () {
    const failedThread = threadDetail(250, { status: "failed", latestRunId: runId });
    const envId = EnvironmentId.make("env-remote");
    const fullError = "Terminal failure: root cause details";
    const errId = TurnItemId.make("err-latest");
    const baseItem = makeTimeline(1)[0]!;

    const activityCalls: Array<OrchestratorMcpThreadReadInput> = [];
    const reader: SessionViewThreadReader = (input) => {
      if (input.view !== "activity") {
        return Effect.succeed({
          thread: failedThread,
          recentRuns: [],
          items: [],
          nextPosition: null,
          hasMore: false,
        });
      }
      activityCalls.push(input);
      if (input.itemId === errId) {
        return Effect.succeed({
          thread: failedThread,
          recentRuns: [],
          items: [
            {
              ...baseItem,
              position: 5,
              itemId: errId,
              type: "error",
              status: "failed",
              text: fullError.slice(input.textOffset ?? 0),
            },
          ],
          nextPosition: 5,
          hasMore: false,
        });
      }
      const isFirst = (input.afterPosition ?? -1) < 0;
      return Effect.succeed({
        thread: failedThread,
        recentRuns: [],
        items: [
          isFirst
            ? {
                ...baseItem,
                position: 0,
                itemId: TurnItemId.make("err-early"),
                type: "error",
                status: "failed",
                text: "earlier error",
              }
            : {
                ...baseItem,
                position: 5,
                itemId: errId,
                type: "error",
                status: "failed",
                text: fullError.slice(0, 12),
                textTruncated: true,
                nextTextOffset: 12,
              },
        ],
        nextPosition: isFirst ? 0 : 5,
        hasMore: isFirst,
      });
    };

    const output = yield* readSessionView(reader, {
      threadId,
      view: "messages",
      environmentId: envId,
      messagesLimit: 0,
    });
    assert.strictEqual(output.error, fullError);
    assert.isTrue(activityCalls.every((c) => c.environmentId === envId));
    assert.deepStrictEqual(
      activityCalls.filter((c) => c.itemId === undefined).map((c) => c.afterPosition),
      [-1, 0],
    );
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
