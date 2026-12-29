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

import {
  makeSessionViewReadPage,
  makeSessionViewThreadDetail,
  makeSessionViewTimelineItem,
} from "./sessionView.testkit.ts";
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

const readPage = (
  thread: OrchestratorMcpThreadDetail,
  items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>,
  overrides: Parameters<typeof makeSessionViewReadPage>[2] = {},
) => Effect.succeed(makeSessionViewReadPage(thread, items, overrides));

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
    return readPage(threadDetail(timeline.length), page, {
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

    const prLink = {
      host: "github.com",
      repository: "example/repo",
      number: 42,
      url: "https://example.invalid/pr/42",
      source: "created" as const,
      state: "open" as const,
      watching: false,
      watchStartedAt: null,
    };
    const prPreserved = yield* readSessionView(
      (input) => {
        const isFirst = input.beforePosition === undefined;
        const pageDetail = threadDetail(2, {
          pullRequestCount: 1,
          ...(isFirst ? { pullRequests: [prLink], openPullRequestCount: 1 } : {}),
        });
        return readPage(pageDetail, [timeline[isFirst ? 1 : 0]!], {
          earlierPosition: isFirst ? 1 : null,
        });
      },
      { threadId, view: "messages", messagesLimit: 2 },
    );
    assert.deepStrictEqual(prPreserved.thread.pullRequests, [prLink]);
    assert.strictEqual(prPreserved.thread.openPullRequestCount, 1);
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
      if (input.view !== "activity") return readPage(failedThread, []);
      activityCalls.push(input);
      if (input.itemId === errId) {
        return readPage(failedThread, [
          {
            ...baseItem,
            position: 5,
            itemId: errId,
            type: "error",
            status: "failed",
            text: fullError.slice(input.textOffset ?? 0),
          },
        ]);
      }
      if (input.beforePosition === undefined) {
        return readPage(
          failedThread,
          [
            {
              ...baseItem,
              position: 10,
              itemId: TurnItemId.make("asst-after-err"),
              type: "assistant_message",
              text: "trailing notice",
            },
          ],
          { earlierPosition: 10 },
        );
      }
      return readPage(
        failedThread,
        [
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
        { earlierPosition: 5, hasMore: true },
      );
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
            return readPage(
              detail,
              [{ ...baseItem, position: isFirst ? 0 : 1, runId: isFirst ? olderRun : runId }],
              { hasMore: isFirst, earlierPosition: null },
            );
          }
          const scoped = [
            { ...baseItem, position: 298, itemId: TurnItemId.make("old-item"), runId: olderRun },
            { ...baseItem, position: 299, itemId: TurnItemId.make("new-item"), runId },
          ].filter((item) => input.runId === undefined || item.runId === input.runId);
          return readPage(detail, scoped, { earlierPosition: null });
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

it.effect(
  "reads latest run error across forward-only peers omitting or nulling earlierPosition",
  () =>
    Effect.gen(function* () {
      const failedThread = threadDetail(200, { status: "failed", latestRunId: runId });
      const baseItem = makeTimeline(1)[0]!;

      for (const earlierOverride of [{}, { earlierPosition: null }] as const) {
        const calls: Array<OrchestratorMcpThreadReadInput> = [];
        const reader: SessionViewThreadReader = (input) => {
          if (input.view !== "activity") return readPage(failedThread, []);
          calls.push(input);
          if (input.afterPosition === undefined) {
            return readPage(failedThread, [{ ...baseItem, position: 0, text: "older" }], {
              hasMore: true,
              ...earlierOverride,
            });
          }
          return readPage(
            failedThread,
            [
              {
                ...baseItem,
                position: 1,
                itemId: TurnItemId.make("err-forward"),
                type: "error",
                status: "failed",
                text: "forward-only boom",
              },
            ],
            earlierOverride,
          );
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
      }
    }),
);

it("validates --limit and --run-id flag combinations cleanly", () => {
  const check = (
    overrides: Partial<Parameters<typeof threadShowForkFlagError>[0]>,
  ): string | null =>
    threadShowForkFlagError({
      all: false,
      afterPosition: Option.none(),
      limit: Option.none(),
      itemId: undefined,
      runId: undefined,
      ...overrides,
    });
  assert.strictEqual(check({ limit: Option.some(50) }), "--limit requires --after-position.");
  assert.strictEqual(
    check({ all: true, afterPosition: Option.some(-1), limit: Option.some(50) }),
    "--limit cannot be combined with --all or --item-id.",
  );
  assert.strictEqual(
    check({ limit: Option.some(50), itemId: "item-1" }),
    "--limit cannot be combined with --all or --item-id.",
  );
  assert.strictEqual(
    check({ itemId: "item-1", runId: "run-1" }),
    "--item-id cannot be combined with --all, --after-position, or --run-id.",
  );
  assert.strictEqual(
    check({ all: true, afterPosition: Option.some(0) }),
    "--all cannot be combined with --after-position.",
  );
  assert.isNull(check({ afterPosition: Option.some(-1), limit: Option.some(50), runId: "run-1" }));
});

it.effect(
  "does not duplicate stalled text chunks, scans past newer runs, and bounds error scan pages",
  () =>
    Effect.gen(function* () {
      const baseItem = makeTimeline(1)[0]!;

      const stalledReader: SessionViewThreadReader = () =>
        readPage(threadDetail(1), [
          { ...baseItem, text: "part-1", textTruncated: true, nextTextOffset: 6 },
        ]);
      const stalledOut = yield* readSessionView(stalledReader, {
        threadId,
        view: "messages",
        afterPosition: -1,
        limit: 1,
      });
      assert.strictEqual(stalledOut.items[0]?.text, "part-1\n... [truncated]");
      assert.strictEqual(stalledOut.truncated, true);

      const noOffsetOut = yield* readSessionView(
        () =>
          readPage(threadDetail(1), [
            { ...baseItem, text: "first-only", textTruncated: true, nextTextOffset: null },
          ]),
        { threadId, view: "messages", afterPosition: -1, limit: 1 },
      );
      assert.strictEqual(noOffsetOut.items[0]?.text, "first-only\n... [truncated]");
      assert.strictEqual(noOffsetOut.truncated, true);

      const missingContinuationOut = yield* readSessionView(
        (input) =>
          input.itemId !== undefined
            ? readPage(threadDetail(1), [])
            : readPage(threadDetail(1), [
                { ...baseItem, text: "head", textTruncated: true, nextTextOffset: 4 },
              ]),
        { threadId, view: "messages", afterPosition: -1, limit: 1 },
      );
      assert.strictEqual(missingContinuationOut.items[0]?.text, "head\n... [truncated]");
      assert.strictEqual(missingContinuationOut.truncated, true);

      const failedThread = threadDetail(200, { status: "failed", latestRunId: runId });
      const newerRun = RunId.make("run:show-limit-newer");
      let observedErrorRunId: RunId | undefined;
      const newerRunReader: SessionViewThreadReader = (input) => {
        if (input.view !== "activity") return readPage(failedThread, []);
        observedErrorRunId = input.runId;
        if (input.beforePosition === undefined) {
          return readPage(
            failedThread,
            [{ ...baseItem, position: 20, runId: newerRun, text: "newer-run-item" }],
            { earlierPosition: 20 },
          );
        }
        return readPage(
          failedThread,
          [
            {
              ...baseItem,
              position: 10,
              itemId: TurnItemId.make("err-under-newer"),
              runId,
              type: "error",
              status: "failed",
              text: "older-failed-run-error",
            },
          ],
          { earlierPosition: 10 },
        );
      };
      const newerRunOut = yield* readSessionView(newerRunReader, {
        threadId,
        view: "messages",
        messagesLimit: 0,
      });
      assert.strictEqual(observedErrorRunId, runId);
      assert.strictEqual(newerRunOut.error, "older-failed-run-error");

      let scanPages = 0;
      const hugeFailedReader: SessionViewThreadReader = (input) => {
        if (input.view !== "activity") return readPage(failedThread, []);
        scanPages += 1;
        const pos = (input.beforePosition ?? 1000) - 10;
        return readPage(
          failedThread,
          [{ ...baseItem, position: pos, runId, text: `step-${pos}` }],
          {
            earlierPosition: pos,
            hasMore: true,
          },
        );
      };
      const hugeOut = yield* readSessionView(hugeFailedReader, {
        threadId,
        view: "messages",
        messagesLimit: 0,
      });
      assert.isNull(hugeOut.error);
      assert.isAtMost(scanPages, 5);

      let fwdPages = 0;
      const fwdOut = yield* readSessionView(
        (input) =>
          input.view !== "activity"
            ? readPage(failedThread, [])
            : ((fwdPages += 1),
              readPage(failedThread, [{ ...baseItem, position: (input.afterPosition ?? -1) + 1 }], {
                hasMore: true,
                earlierPosition: null,
              })),
        { threadId, view: "messages", messagesLimit: 0 },
      );
      assert.isNull(fwdOut.error);
      assert.isAtMost(fwdPages, 5);
    }),
);

it.effect(
  "enforces maxResponseBytes across envelope and error, marks latest truncation without dropping error, and avoids cutting whole activity items",
  () =>
    Effect.gen(function* () {
      const baseItem = makeTimeline(1)[0]!;
      const oneMiB = 1_048_576;

      // Latest mode dropping older items marks truncated=true while keeping hasMore=false.
      const manyItems = Array.from({ length: 30 }, (_, position) => ({
        ...baseItem,
        position,
        itemId: TurnItemId.make(`latest-${position}`),
        type: "assistant_message" as const,
        text: "x".repeat(60_000),
      }));
      const latestTrimmed = yield* readSessionView(
        () => readPage(threadDetail(30), manyItems, { earlierPosition: null }),
        { threadId, view: "messages", messagesLimit: 30, maxResponseBytes: oneMiB },
      );
      assert.isBelow(latestTrimmed.items.length, 30);
      assert.strictEqual(latestTrimmed.hasMore, false);
      assert.strictEqual(latestTrimmed.truncated, true);
      assert.isAtMost(Buffer.byteLength(JSON.stringify(latestTrimmed), "utf8"), oneMiB);

      // Oversized newest item on a failed thread keeps hasMore=false, marks truncated=true, and preserves error.
      const failedThread = threadDetail(2, { status: "failed", latestRunId: runId });
      const oversizedLatest = yield* readSessionView(
        (input) => {
          if (input.view === "activity") {
            return readPage(
              failedThread,
              [
                {
                  ...baseItem,
                  position: 2,
                  itemId: TurnItemId.make("err-oversized"),
                  type: "error",
                  status: "failed",
                  text: "fatal crash",
                },
              ],
              { earlierPosition: null },
            );
          }
          return readPage(
            failedThread,
            [
              { ...baseItem, position: 0, itemId: TurnItemId.make("older"), text: "older" },
              {
                ...baseItem,
                position: 1,
                itemId: TurnItemId.make("huge"),
                type: "assistant_message",
                text: "z".repeat(3_000_000),
              },
            ],
            { earlierPosition: null },
          );
        },
        { threadId, view: "messages", messagesLimit: 10, maxResponseBytes: oneMiB },
      );
      assert.strictEqual(oversizedLatest.items.length, 1);
      assert.strictEqual(oversizedLatest.hasMore, false);
      assert.strictEqual(oversizedLatest.truncated, true);
      assert.strictEqual(oversizedLatest.error, "fatal crash");
      assert.isAtMost(Buffer.byteLength(JSON.stringify(oversizedLatest), "utf8"), oneMiB);

      // Activity view emits whole items that fit instead of halving them, and ends the page
      // before an item whose serialized JSON exceeds remaining budget instead of truncating it.
      const reasoningFit = yield* readSessionView(
        () =>
          readPage(
            threadDetail(3),
            [
              {
                ...baseItem,
                position: 0,
                itemId: TurnItemId.make("r-0"),
                type: "reasoning",
                text: "a".repeat(474_000),
              },
              {
                ...baseItem,
                position: 1,
                itemId: TurnItemId.make("r-1"),
                type: "reasoning",
                text: "b".repeat(474_000),
              },
              {
                ...baseItem,
                position: 2,
                itemId: TurnItemId.make("r-2"),
                type: "reasoning",
                text: "s".repeat(60_000),
              },
            ],
            { earlierPosition: null },
          ),
        { threadId, view: "activity", afterPosition: -1, limit: 10, maxResponseBytes: oneMiB },
      );
      assert.strictEqual(reasoningFit.items.length, 3);
      assert.strictEqual(reasoningFit.items[1]?.text.length, 474_000);
      assert.strictEqual(reasoningFit.items[2]?.text.length, 60_000);
      assert.strictEqual(reasoningFit.hasMore, false);
      assert.strictEqual(reasoningFit.truncated, false);
      assert.isAtMost(Buffer.byteLength(JSON.stringify(reasoningFit), "utf8"), oneMiB);

      const toolJson = JSON.stringify({
        toolName: "bash",
        input: { command: "echo hi" },
        output: { stdout: "t".repeat(80_000) },
      });
      const toolEndPage = yield* readSessionView(
        () =>
          readPage(
            threadDetail(3),
            [
              {
                ...baseItem,
                position: 0,
                itemId: TurnItemId.make("t-0"),
                type: "reasoning",
                text: "a".repeat(474_000),
              },
              {
                ...baseItem,
                position: 1,
                itemId: TurnItemId.make("t-1"),
                type: "reasoning",
                text: "b".repeat(474_000),
              },
              {
                ...baseItem,
                position: 2,
                itemId: TurnItemId.make("t-2"),
                type: "dynamic_tool",
                toolName: "bash",
                text: toolJson,
              },
            ],
            { earlierPosition: null },
          ),
        { threadId, view: "activity", afterPosition: -1, limit: 10, maxResponseBytes: oneMiB },
      );
      assert.strictEqual(toolEndPage.items.length, 2);
      assert.strictEqual(toolEndPage.hasMore, true);
      assert.strictEqual(toolEndPage.truncated, true);
      assert.isAtMost(Buffer.byteLength(JSON.stringify(toolEndPage), "utf8"), oneMiB);

      // Failed activity view with a large inline error still stays within 1 MiB.
      const largeInlineError = yield* readSessionView(
        () =>
          readPage(
            threadDetail(3, { status: "failed", latestRunId: runId }),
            [
              {
                ...baseItem,
                position: 0,
                itemId: TurnItemId.make("e-0"),
                type: "reasoning",
                text: "a".repeat(300_000),
              },
              {
                ...baseItem,
                position: 1,
                itemId: TurnItemId.make("e-1"),
                type: "reasoning",
                text: "b".repeat(300_000),
              },
              {
                ...baseItem,
                position: 2,
                itemId: TurnItemId.make("e-2"),
                type: "error",
                status: "failed",
                text: "e".repeat(400_000),
              },
            ],
            { earlierPosition: null },
          ),
        { threadId, view: "activity", messagesLimit: 10, maxResponseBytes: oneMiB },
      );
      assert.isNotNull(largeInlineError.error);
      assert.strictEqual(largeInlineError.truncated, true);
      assert.isAtMost(Buffer.byteLength(largeInlineError.error ?? "", "utf8"), 20_000);
      assert.isAtMost(Buffer.byteLength(JSON.stringify(largeInlineError), "utf8"), oneMiB);

      const bigErr = "e".repeat(100_000);
      const failedOne = threadDetail(1, { status: "failed", latestRunId: runId });
      const errItem = {
        ...baseItem,
        itemId: TurnItemId.make("e-big"),
        type: "error",
        status: "failed" as const,
        text: bigErr,
      };
      const unbounded = yield* readSessionView(() => readPage(failedOne, [errItem]), {
        threadId,
        view: "activity",
      });
      assert.strictEqual(unbounded.error, bigErr);
      assert.strictEqual(unbounded.truncated, false);
      const msgErr = yield* readSessionView(
        (i) => readPage(failedOne, i.view === "activity" ? [errItem] : []),
        { threadId, view: "messages" },
      );
      assert.strictEqual(msgErr.truncated, true);
      assert.isAtMost(Buffer.byteLength(msgErr.error ?? "", "utf8"), 20_000);

      let itemIdCalls = 0;
      const dynItem = makeSessionViewTimelineItem({
        position: 0,
        itemId: "dyn-b",
        type: "dynamic_tool",
        toolName: "custom_tool",
        args: { bounded: "kept" },
        text: JSON.stringify({
          toolName: "custom_tool",
          input: { huge: "x".repeat(50_000) },
          output: { ok: true },
        }),
      });
      const single = yield* readSessionView(
        () => ((itemIdCalls += 1), readPage(failedOne, [dynItem])),
        { threadId, view: "activity", itemId: dynItem.itemId },
      );
      assert.strictEqual(itemIdCalls, 1);
      assert.isNull(single.error);
      assert.deepStrictEqual(single.items[0]?.args, { bounded: "kept" });
      assert.strictEqual(single.items[0]?.output, '{"ok":true}');

      const oversizedMeta = makeSessionViewTimelineItem({
        position: 0,
        itemId: "meta-huge",
        type: "dynamic_tool",
        toolName: "t".repeat(500_000),
        proxyName: "p".repeat(500_000),
        callId: "c".repeat(500_000),
        text: "short body",
      });
      const metaBounded = yield* readSessionView(
        () => readPage(threadDetail(1), [oversizedMeta], { earlierPosition: null }),
        { threadId, view: "trace", afterPosition: -1, limit: 1, maxResponseBytes: oneMiB },
      );
      assert.strictEqual(metaBounded.items.length, 1);
      assert.strictEqual(metaBounded.truncated, true);
      assert.isNull(metaBounded.items[0]?.toolName);
      assert.isNull(metaBounded.items[0]?.proxyName);
      assert.isNull(metaBounded.items[0]?.callId);
      assert.strictEqual(metaBounded.items[0]?.text, "short body");
      assert.isAtMost(Buffer.byteLength(JSON.stringify(metaBounded), "utf8"), oneMiB);
    }),
);

it.effect(
  "splits multi-line command_execution activity output using commandInput/commandOutput",
  () =>
    Effect.gen(function* () {
      const baseItem = makeTimeline(1)[0]!;
      const heredocInput = "cat <<'EOF'\nline-one\nline-two\nEOF";
      const heredocOutput = "line-one\nline-two\n";
      const noOutputInput = "echo a\necho b";
      const chunkedId = TurnItemId.make("cmd-chunked");
      const chunkedPart1 = "cat <<'EOF'\nfirst-half\n";
      const chunkedPart2 = "second-half\nEOF";
      const chunkedOutput = "chunked-out";

      const reader: SessionViewThreadReader = (input) => {
        if (input.itemId === chunkedId) {
          return readPage(threadDetail(3), [
            {
              ...baseItem,
              position: 2,
              itemId: chunkedId,
              type: "command_execution",
              text: `${chunkedPart2}\n${chunkedOutput}`,
              commandInput: chunkedPart2,
              commandOutput: chunkedOutput,
              textTruncated: false,
            },
          ]);
        }
        return readPage(
          threadDetail(3),
          [
            {
              ...baseItem,
              position: 0,
              itemId: TurnItemId.make("cmd-heredoc"),
              type: "command_execution",
              args: { command: heredocInput },
              text: `$ ${heredocInput}\n${heredocOutput}`,
              commandInput: heredocInput,
              commandOutput: heredocOutput,
            },
            {
              ...baseItem,
              position: 1,
              itemId: TurnItemId.make("cmd-no-output"),
              type: "command_execution",
              text: `$ ${noOutputInput}`,
              commandInput: noOutputInput,
            },
            {
              ...baseItem,
              position: 2,
              itemId: chunkedId,
              type: "command_execution",
              text: `$ ${chunkedPart1}`,
              commandInput: chunkedPart1,
              textTruncated: true,
              nextTextOffset: 2 + chunkedPart1.length,
            },
          ],
          { earlierPosition: null },
        );
      };

      const output = yield* readSessionView(reader, {
        threadId,
        view: "activity",
        afterPosition: -1,
        limit: 10,
      });
      assert.deepStrictEqual(output.items[0]?.args, { command: heredocInput });
      assert.strictEqual(output.items[0]?.output, heredocOutput);
      assert.deepStrictEqual(output.items[1]?.args, { command: noOutputInput });
      assert.isNull(output.items[1]?.output);
      assert.deepStrictEqual(output.items[2]?.args, { command: `${chunkedPart1}${chunkedPart2}` });
      assert.strictEqual(output.items[2]?.output, chunkedOutput);
    }),
);
