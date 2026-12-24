import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestratorMcpThreadDetail,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeSessionViewThreadDetail, makeSessionViewTimelineItem } from "./sessionView.testkit.ts";
import { threadShowForkFlagError } from "./sessionViewCli.ts";
import { readSessionView, type SessionViewThreadReader } from "./sessionViewReader.ts";

const threadId = ThreadId.make("thread:show-limit");
const projectId = ProjectId.make("project:show-limit");
const runId = RunId.make("run:show-limit-1");

const threadDetail = (
  itemCount: number,
  overrides: Partial<OrchestratorMcpThreadDetail> = {},
): OrchestratorMcpThreadDetail =>
  makeSessionViewThreadDetail({
    threadId,
    projectId,
    title: "Forward limit CLI",
    latestRunId: runId,
    itemCount,
    ...overrides,
  });

const makeTimeline = (count: number): ReadonlyArray<OrchestratorMcpThreadTimelineItem> =>
  Array.from({ length: count }, (_, position) =>
    makeSessionViewTimelineItem({
      position,
      itemId: `item-${position}`,
      sourceThreadId: threadId,
      runId,
      type: position % 2 === 0 ? "user_message" : "assistant_message",
      createdBy: position % 2 === 0 ? "user" : "agent",
      text: `entry-${position}`,
      finalized: position !== 1,
    }),
  );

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

it.effect("resolves the latest run error backward across pages with environment forwarding", () =>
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
      if (input.beforePosition === undefined) {
        return Effect.succeed({
          thread: failedThread,
          recentRuns: [],
          items: [
            {
              ...baseItem,
              position: 10,
              itemId: TurnItemId.make("asst-after-err"),
              type: "assistant_message",
              text: "trailing notice",
            },
          ],
          nextPosition: 10,
          earlierPosition: 10,
          hasMore: false,
        });
      }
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
            text: fullError.slice(0, 12),
            textTruncated: true,
            nextTextOffset: 12,
          },
        ],
        nextPosition: 5,
        earlierPosition: 5,
        hasMore: true,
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
      activityCalls.filter((c) => c.itemId === undefined).map((c) => c.beforePosition),
      [undefined, 10],
    );
  }),
);

it.effect(
  "stops latest run error scan at prior runs, skips it on non-final pages, and skips non-failed runs",
  () =>
    Effect.gen(function* () {
      const olderRun = RunId.make("run:show-limit-0");
      const failedThread = threadDetail(300, { status: "failed", latestRunId: runId });
      const interruptedThread = threadDetail(300, { status: "interrupted", latestRunId: runId });
      const baseItem = makeTimeline(1)[0]!;
      const calls: Array<OrchestratorMcpThreadReadInput> = [];

      const makeReader =
        (detail: OrchestratorMcpThreadDetail): SessionViewThreadReader =>
        (input) => {
          calls.push(input);
          if (input.afterPosition !== undefined) {
            const isFirst = input.afterPosition < 0;
            return Effect.succeed({
              thread: detail,
              recentRuns: [],
              items: [
                { ...baseItem, position: isFirst ? 0 : 1, runId: isFirst ? olderRun : runId },
              ],
              nextPosition: isFirst ? 0 : 1,
              hasMore: isFirst,
              earlierPosition: null,
            });
          }
          return Effect.succeed({
            thread: detail,
            recentRuns: [],
            items: [
              { ...baseItem, position: 298, itemId: TurnItemId.make("old-item"), runId: olderRun },
              { ...baseItem, position: 299, itemId: TurnItemId.make("new-item"), runId },
            ],
            nextPosition: 299,
            earlierPosition: 298,
            hasMore: false,
          });
        };

      const midPage = yield* readSessionView(makeReader(failedThread), {
        threadId,
        view: "activity",
        afterPosition: -1,
        limit: 1,
      });
      assert.strictEqual(midPage.hasMore, true);
      assert.strictEqual(midPage.error, null);
      assert.strictEqual(calls.length, 1);

      const endPage = yield* readSessionView(makeReader(failedThread), {
        threadId,
        view: "activity",
        afterPosition: 0,
        limit: 1,
      });
      assert.strictEqual(endPage.hasMore, false);
      assert.strictEqual(endPage.error, null);
      assert.strictEqual(calls.length, 3);
      assert.strictEqual(calls[2]?.beforePosition, undefined);

      calls.length = 0;
      const interruptedEnd = yield* readSessionView(makeReader(interruptedThread), {
        threadId,
        view: "trace",
        afterPosition: 0,
        limit: 1,
      });
      assert.strictEqual(interruptedEnd.hasMore, false);
      assert.strictEqual(interruptedEnd.error, null);
      assert.strictEqual(calls.length, 1);
    }),
);

it.effect("reads latest run error across forward-only peers omitting earlierPosition", () =>
  Effect.gen(function* () {
    const failedThread = threadDetail(200, { status: "failed", latestRunId: runId });
    const baseItem = makeTimeline(1)[0]!;
    const calls: Array<OrchestratorMcpThreadReadInput> = [];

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
      calls.push(input);
      if (input.afterPosition === undefined) {
        return Effect.succeed({
          thread: failedThread,
          recentRuns: [],
          items: [{ ...baseItem, position: 0, text: "older" }],
          nextPosition: 0,
          hasMore: true,
        });
      }
      return Effect.succeed({
        thread: failedThread,
        recentRuns: [],
        items: [
          {
            ...baseItem,
            position: 1,
            itemId: TurnItemId.make("err-forward"),
            type: "error",
            status: "failed",
            text: "forward-only boom",
          },
        ],
        nextPosition: 1,
        hasMore: false,
      });
    };

    const output = yield* readSessionView(reader, {
      threadId,
      view: "messages",
      messagesLimit: 0,
    });
    assert.strictEqual(output.error, "forward-only boom");
    assert.deepStrictEqual(
      calls.map((c) => c.afterPosition),
      [undefined, 0],
    );
  }),
);

it("validates --limit and --run-id flag combinations cleanly", () => {
  assert.strictEqual(
    threadShowForkFlagError({
      all: false,
      afterPosition: Option.none(),
      limit: Option.some(50),
      itemId: undefined,
      runId: undefined,
    }),
    "--limit requires --after-position.",
  );
  assert.strictEqual(
    threadShowForkFlagError({
      all: true,
      afterPosition: Option.some(-1),
      limit: Option.some(50),
      itemId: undefined,
      runId: undefined,
    }),
    "--limit cannot be combined with --all or --item-id.",
  );
  assert.strictEqual(
    threadShowForkFlagError({
      all: false,
      afterPosition: Option.none(),
      limit: Option.some(50),
      itemId: "item-1",
      runId: undefined,
    }),
    "--limit cannot be combined with --all or --item-id.",
  );
  assert.strictEqual(
    threadShowForkFlagError({
      all: false,
      afterPosition: Option.none(),
      limit: Option.none(),
      itemId: "item-1",
      runId: "run-1",
    }),
    "--item-id cannot be combined with --all, --after-position, or --run-id.",
  );
  assert.strictEqual(
    threadShowForkFlagError({
      all: false,
      afterPosition: Option.some(-1),
      limit: Option.some(50),
      itemId: undefined,
      runId: "run-1",
    }),
    null,
  );
});
