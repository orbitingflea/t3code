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

import {
  buildThreadShowViewOutput,
  threadShowForkFlagError,
  type SessionViewThreadReader,
} from "./threadShowCli.ts";

const threadId = ThreadId.make("thread:show-limit");
const projectId = ProjectId.make("project:show-limit");
const runId = RunId.make("run:show-limit-1");

const threadDetail = (
  itemCount: number,
  status: OrchestratorMcpThreadDetail["status"] = "completed",
): OrchestratorMcpThreadDetail => ({
  threadId,
  projectId,
  title: "Forward limit CLI",
  createdBy: "user",
  creationSource: "web",
  status,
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

const makeStubReader =
  (
    timeline: ReadonlyArray<OrchestratorMcpThreadTimelineItem>,
    calls: Array<OrchestratorMcpThreadReadInput>,
    status: OrchestratorMcpThreadDetail["status"] = "completed",
  ): SessionViewThreadReader =>
  (args) => {
    calls.push(args);
    const limit = args.limit ?? 100;
    if (args.afterPosition !== undefined) {
      const matching = timeline.filter((item) => item.position > args.afterPosition!);
      const page = matching.slice(0, limit);
      return Effect.succeed({
        thread: threadDetail(timeline.length, status),
        recentRuns: [],
        items: page,
        nextPosition: page.at(-1)?.position ?? null,
        hasMore: matching.length > page.length,
        earlierPosition: null,
      });
    }
    const before = args.beforePosition ?? Number.POSITIVE_INFINITY;
    const matching = timeline.filter((item) => item.position < before);
    const page = matching.slice(Math.max(0, matching.length - limit));
    return Effect.succeed({
      thread: threadDetail(timeline.length, status),
      recentRuns: [],
      items: page,
      nextPosition: page.at(-1)?.position ?? null,
      hasMore: false,
      earlierPosition: matching.length > page.length ? (page[0]?.position ?? null) : null,
    });
  };

it.effect("paginates forward with --after-position and --limit without skipping early items", () =>
  Effect.gen(function* () {
    const timeline = makeTimeline(5);
    const calls: Array<OrchestratorMcpThreadReadInput> = [];
    const reader = makeStubReader(timeline, calls);

    const p1 = yield* buildThreadShowViewOutput(reader, {
      threadId,
      view: "trace",
      all: false,
      afterPosition: -1,
      limit: 2,
      messagesLimit: 10,
    });
    assert.deepStrictEqual(
      p1.items.map((i) => i.position),
      [0, 1],
    );
    assert.strictEqual(p1.items[1]?.finalized, false);
    assert.strictEqual(p1.hasMore, true);

    const p2 = yield* buildThreadShowViewOutput(reader, {
      threadId,
      view: "trace",
      all: false,
      afterPosition: 1,
      limit: 2,
      messagesLimit: 10,
    });
    assert.deepStrictEqual(
      p2.items.map((i) => i.position),
      [2, 3],
    );
    assert.strictEqual(p2.hasMore, true);

    const p3 = yield* buildThreadShowViewOutput(reader, {
      threadId,
      view: "trace",
      all: false,
      afterPosition: 3,
      limit: 2,
      messagesLimit: 10,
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
      const cappedCalls: Array<OrchestratorMcpThreadReadInput> = [];
      const capped = yield* buildThreadShowViewOutput(makeStubReader(timeline, cappedCalls), {
        threadId,
        view: "trace",
        all: false,
        afterPosition: -1,
        limit: 150,
        messagesLimit: 10,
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
      const uncapped = yield* buildThreadShowViewOutput(makeStubReader(timeline, uncappedCalls), {
        threadId,
        view: "trace",
        all: false,
        afterPosition: -1,
        messagesLimit: 10,
      });
      assert.strictEqual(uncapped.items.length, 230);
      assert.strictEqual(uncapped.hasMore, false);
      assert.strictEqual(uncappedCalls.length, 3);
    }),
);

it.effect("reads latest run error newest-first on failed threads", () =>
  Effect.gen(function* () {
    const timeline: Array<OrchestratorMcpThreadTimelineItem> = [
      ...makeTimeline(120),
      {
        position: 120,
        itemId: TurnItemId.make("item-err"),
        visibility: "local",
        sourceThreadId: threadId,
        runId,
        messageId: null,
        type: "error",
        createdBy: "system",
        creationSource: "server",
        status: "failed",
        title: null,
        text: "Provider crashed",
        textTruncated: false,
        nextTextOffset: null,
        updatedAt: "2026-08-04T12:00:02.000Z",
        finalized: true,
      },
    ];
    const calls: Array<OrchestratorMcpThreadReadInput> = [];
    const remoteEnv = EnvironmentId.make("env-remote-1");
    const output = yield* buildThreadShowViewOutput(makeStubReader(timeline, calls, "failed"), {
      threadId,
      view: "trace",
      all: false,
      afterPosition: 119,
      limit: 1,
      environmentId: remoteEnv,
      messagesLimit: 10,
    });
    assert.strictEqual(output.error, "Provider crashed");
    const activityCalls = calls.filter((c) => c.view === "activity");
    assert.strictEqual(activityCalls.length, 1);
    assert.strictEqual(activityCalls[0]?.environmentId, remoteEnv);
    assert.isUndefined(activityCalls[0]?.beforePosition);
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
