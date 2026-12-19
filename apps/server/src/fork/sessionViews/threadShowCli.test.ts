import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestratorMcpThreadDetail,
  type OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { Command } from "effect/cli";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { vi } from "vite-plus/test";

import type { McpToolSession } from "../../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../../serverRuntimeState.ts";
import { threadCommand, ThreadToolSessionConnector } from "../../cli/thread.ts";
import type { ThreadShowViewJsonOutput } from "./threadShowCli.ts";

vi.mock("../../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: () =>
        Effect.map(DateTime.now, (expiresAt) => ({
          sessionId: AuthSessionId.make("test-session"),
          token: "synthetic-token",
          expiresAt,
        })),
      revokeSession: () => Effect.succeed(true),
    }),
  };
});

const threadId = ThreadId.make("thread:show-cli");
const projectId = ProjectId.make("project:show-cli");
const runId = RunId.make("run:show-cli-1");

const threadDetail = (itemCount: number): OrchestratorMcpThreadDetail => ({
  threadId,
  projectId,
  title: "Session views CLI",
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

const makeItem = (
  overrides: Omit<Partial<OrchestratorMcpThreadTimelineItem>, "itemId"> & {
    readonly position: number;
    readonly itemId: string;
    readonly type: string;
  },
): OrchestratorMcpThreadTimelineItem => ({
  visibility: "local",
  sourceThreadId: threadId,
  runId,
  messageId: null,
  createdBy: "user",
  creationSource: "web",
  status: "completed",
  title: null,
  text: "",
  textTruncated: false,
  nextTextOffset: null,
  updatedAt: "2026-08-04T12:00:01.000Z",
  ...overrides,
  itemId: TurnItemId.make(overrides.itemId),
});

const runShow = (baseDir: string, argv: ReadonlyArray<string>, call: McpToolSession["call"]) =>
  Effect.gen(function* () {
    const run = Command.runWith(threadCommand, { version: "0.0.0" });
    yield* run(["show", "--base-dir", baseDir, ...argv]);
    const lines = yield* TestConsole.logLines;
    return lines.map(String);
  }).pipe(
    Effect.provide(TestConsole.layer),
    Effect.provideService(ThreadToolSessionConnector, () => Effect.succeed({ call })),
  );

const setupServerDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-show-views-" });
  yield* persistServerRuntimeState({
    path: path.join(baseDir, "userdata", "server-runtime.json"),
    state: yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    }),
  });
  return baseDir;
});

it.effect(
  "t3 thread show preserves default schema when --view and --all are omitted, and paginates full trace with --view trace --all",
  () =>
    Effect.gen(function* () {
      const baseDir = yield* setupServerDir;
      const longTask = `Full task brief ${"k".repeat(40)}`;
      const fullTraceToolText = `[via tool_call] delegate_task(${JSON.stringify({ task: longTask })})`;
      const splitAt = 24;

      const allItems: ReadonlyArray<OrchestratorMcpThreadTimelineItem> = [
        makeItem({
          position: 0,
          itemId: "item-0",
          type: "user_message",
          kind: "user",
          text: "First user request",
        }),
        makeItem({
          position: 1,
          itemId: "item-1",
          type: "dynamic_tool",
          kind: "tool_call",
          toolName: "delegate_task",
          proxyName: "tool_call",
          callId: "call-1",
          isError: false,
          output: null,
          text: fullTraceToolText.slice(0, splitAt),
          textTruncated: true,
          nextTextOffset: splitAt,
        }),
        makeItem({
          position: 2,
          itemId: "item-2",
          type: "assistant_message",
          kind: "assistant",
          createdBy: "agent",
          creationSource: "provider",
          text: "Final reply",
        }),
      ];

      const calls: Array<Record<string, unknown>> = [];
      const call: McpToolSession["call"] = (_tool, rawArgs) => {
        const args = rawArgs as Record<string, unknown>;
        calls.push(args);
        if (args.itemId === "item-1") {
          const offset = Number(args.textOffset ?? 0);
          return Effect.succeed({
            structuredContent: {
              thread: threadDetail(allItems.length),
              recentRuns: [],
              items: [
                makeItem({
                  position: 1,
                  itemId: "item-1",
                  type: "dynamic_tool",
                  kind: "tool_call",
                  toolName: "delegate_task",
                  proxyName: "tool_call",
                  callId: "call-1",
                  isError: false,
                  output: null,
                  text: fullTraceToolText.slice(offset),
                  textTruncated: false,
                  nextTextOffset: null,
                }),
              ],
              nextPosition: 1,
              hasMore: false,
              earlierPosition: null,
            },
          });
        }
        const view = args.view ?? "messages";
        const filtered =
          view === "messages"
            ? allItems.filter(
                (item) => item.type === "user_message" || item.type === "assistant_message",
              )
            : allItems;
        const after = typeof args.afterPosition === "number" ? args.afterPosition : -1;
        const pageSize = view === "trace" ? 2 : Number(args.limit ?? 10);
        const matching = filtered.filter((item) => item.position > after);
        const page = matching.slice(0, pageSize);
        return Effect.succeed({
          structuredContent: {
            thread: threadDetail(allItems.length),
            recentRuns: [],
            items: page,
            nextPosition: page.at(-1)?.position ?? null,
            hasMore: matching.length > page.length,
            earlierPosition: null,
          },
        });
      };

      const defaultLines = yield* runShow(baseDir, ["--json", threadId], call);
      const defaultParsed = JSON.parse(defaultLines.at(-1) ?? "{}") as Record<string, unknown>;
      assert.isUndefined(defaultParsed.view);
      assert.isUndefined(defaultParsed.items);
      assert.deepStrictEqual(defaultParsed.messages, [
        { role: "user", runId, text: "First user request" },
        { role: "assistant", runId, text: "Final reply" },
      ]);

      const traceLines = yield* runShow(
        baseDir,
        ["--view", "trace", "--all", "--json", threadId],
        call,
      );
      const traceParsed = JSON.parse(traceLines.at(-1) ?? "{}") as ThreadShowViewJsonOutput;
      assert.strictEqual(traceParsed.view, "trace");
      assert.lengthOf(traceParsed.items, 3);
      assert.strictEqual(traceParsed.items[0]?.kind, "user");
      assert.strictEqual(traceParsed.items[0]?.position, 0);
      assert.strictEqual(traceParsed.items[1]?.kind, "tool_call");
      assert.strictEqual(traceParsed.items[1]?.position, 1);
      assert.strictEqual(traceParsed.items[1]?.toolName, "delegate_task");
      assert.strictEqual(traceParsed.items[1]?.proxyName, "tool_call");
      assert.strictEqual(traceParsed.items[1]?.callId, "call-1");
      assert.strictEqual(traceParsed.items[1]?.isError, false);
      assert.strictEqual(traceParsed.items[1]?.output, null);
      assert.strictEqual(traceParsed.items[1]?.text, fullTraceToolText);
      assert.deepStrictEqual(traceParsed.items[1]?.args, { task: longTask });
      assert.strictEqual(traceParsed.items[2]?.kind, "assistant");
      assert.deepStrictEqual(traceParsed.messages, [
        { role: "user", runId, text: "First user request" },
        { role: "assistant", runId, text: "Final reply" },
      ]);
      assert.isTrue(calls.some((entry) => entry.view === "trace" && entry.afterPosition === 1));
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
    ),
);

it.effect(
  "t3 thread show --view activity --messages 2 paginates backward and unwraps tool payloads",
  () =>
    Effect.gen(function* () {
      const baseDir = yield* setupServerDir;
      const activityItems: ReadonlyArray<OrchestratorMcpThreadTimelineItem> = [
        makeItem({
          position: 0,
          itemId: "act-0",
          type: "reasoning",
          kind: "thinking",
          text: "Earlier thought",
        }),
        makeItem({
          position: 1,
          itemId: "act-1",
          type: "dynamic_tool",
          kind: "tool_call",
          toolName: "t3_thread_read",
          proxyName: "call_mcp_tool",
          isError: false,
          text: JSON.stringify({
            toolName: "call_mcp_tool",
            input: {
              ServerName: "t3-code",
              ToolName: "tool_call",
              Arguments: { name: "t3_thread_read", arguments: { threadId: "t-1" } },
            },
            output: { items: [1, 2] },
          }),
        }),
        makeItem({
          position: 2,
          itemId: "act-2",
          type: "command_execution",
          kind: "tool_call",
          toolName: "command_execution",
          isError: false,
          text: "$ ls -la\ntotal 4",
        }),
      ];

      const seenEnvs: Array<unknown> = [];
      const call: McpToolSession["call"] = (_tool, rawArgs) => {
        const args = rawArgs as Record<string, unknown>;
        seenEnvs.push(args.environmentId);
        const before =
          typeof args.beforePosition === "number" ? args.beforePosition : Number.POSITIVE_INFINITY;
        const matching = activityItems.filter((item) => item.position < before);
        const page = matching.slice(-1);
        const earlierPosition = matching.length > page.length ? (page[0]?.position ?? null) : null;
        return Effect.succeed({
          structuredContent: {
            thread: threadDetail(activityItems.length),
            recentRuns: [],
            items: page,
            nextPosition: page.at(-1)?.position ?? null,
            hasMore: false,
            earlierPosition,
          },
        });
      };

      const lines = yield* runShow(
        baseDir,
        [
          "--view",
          "activity",
          "--environment",
          "env-remote",
          "--messages",
          "2",
          "--json",
          threadId,
        ],
        call,
      );
      const parsed = JSON.parse(lines.at(-1) ?? "{}") as ThreadShowViewJsonOutput;
      assert.strictEqual(parsed.view, "activity");
      assert.deepStrictEqual(seenEnvs, ["env-remote", "env-remote"]);
      assert.deepStrictEqual(
        parsed.items.map((item) => item.itemId),
        ["act-1", "act-2"],
      );
      assert.strictEqual(parsed.items[0]?.toolName, "t3_thread_read");
      assert.strictEqual(parsed.items[0]?.proxyName, "call_mcp_tool");
      assert.deepStrictEqual(parsed.items[0]?.args, { threadId: "t-1" });
      assert.strictEqual(parsed.items[0]?.output, '{"items":[1,2]}');
      assert.deepStrictEqual(parsed.items[1]?.args, { command: "ls -la" });
      assert.strictEqual(parsed.items[1]?.output, "total 4");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
    ),
);

it.effect(
  "t3 thread show propagates finalized and fromVoice flags for pending and completed voice messages",
  () =>
    Effect.gen(function* () {
      const baseDir = yield* setupServerDir;
      const voiceItems: ReadonlyArray<OrchestratorMcpThreadTimelineItem> = [
        makeItem({
          position: 0,
          itemId: "voice-done",
          type: "user_message",
          kind: "user",
          status: "completed",
          finalized: true,
          fromVoice: true,
          text: "Transcribed voice message",
        }),
        makeItem({
          position: 1,
          itemId: "voice-pending",
          type: "user_message",
          kind: "user",
          status: "completed",
          finalized: false,
          fromVoice: true,
          text: "[Voice message: transcription pending]",
        }),
      ];

      const call: McpToolSession["call"] = () =>
        Effect.succeed({
          structuredContent: {
            thread: threadDetail(voiceItems.length),
            recentRuns: [],
            items: voiceItems,
            nextPosition: 1,
            hasMore: false,
            earlierPosition: null,
          },
        });

      const lines = yield* runShow(
        baseDir,
        ["--view", "messages", "--all", "--json", threadId],
        call,
      );
      const parsed = JSON.parse(lines.at(-1) ?? "{}") as ThreadShowViewJsonOutput;
      assert.lengthOf(parsed.items, 2);
      assert.strictEqual(parsed.items[0]?.status, "completed");
      assert.strictEqual(parsed.items[0]?.finalized, true);
      assert.strictEqual(parsed.items[0]?.fromVoice, true);
      assert.strictEqual(parsed.items[1]?.status, "completed");
      assert.strictEqual(parsed.items[1]?.finalized, false);
      assert.strictEqual(parsed.items[1]?.fromVoice, true);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
    ),
);

it.effect("t3 thread show supports --after-position incremental reads and --item-id lookup", () =>
  Effect.gen(function* () {
    const baseDir = yield* setupServerDir;
    const longBody = `Voice transcript part A. ${"v".repeat(30)}`;
    const splitAt = 16;
    const timeline: ReadonlyArray<OrchestratorMcpThreadTimelineItem> = [
      makeItem({
        position: 0,
        itemId: "inc-0",
        type: "user_message",
        kind: "user",
        text: "Initial prompt",
      }),
      makeItem({
        position: 1,
        itemId: "inc-1",
        type: "assistant_message",
        kind: "assistant",
        createdBy: "agent",
        creationSource: "provider",
        text: longBody.slice(0, splitAt),
        textTruncated: true,
        nextTextOffset: splitAt,
      }),
      makeItem({
        position: 2,
        itemId: "inc-2",
        type: "user_message",
        kind: "user",
        status: "pending",
        text: "[Voice message: transcription pending]",
      }),
    ];

    const call: McpToolSession["call"] = (_tool, rawArgs) => {
      const args = rawArgs as Record<string, unknown>;
      if (typeof args.itemId === "string") {
        const offset = Number(args.textOffset ?? 0);
        if (args.itemId === "inc-1") {
          return Effect.succeed({
            structuredContent: {
              thread: threadDetail(timeline.length),
              recentRuns: [],
              items: [
                makeItem({
                  position: 1,
                  itemId: "inc-1",
                  type: "assistant_message",
                  kind: "assistant",
                  createdBy: "agent",
                  creationSource: "provider",
                  text: longBody.slice(offset),
                  textTruncated: false,
                  nextTextOffset: null,
                }),
              ],
              nextPosition: 1,
              hasMore: false,
              earlierPosition: null,
            },
          });
        }
        return Effect.succeed({
          structuredContent: {
            thread: threadDetail(timeline.length),
            recentRuns: [],
            items: [],
            nextPosition: null,
            hasMore: false,
            earlierPosition: null,
          },
        });
      }
      const after = typeof args.afterPosition === "number" ? args.afterPosition : -1;
      const matching = timeline.filter((item) => item.position > after);
      return Effect.succeed({
        structuredContent: {
          thread: threadDetail(timeline.length),
          recentRuns: [],
          items: matching,
          nextPosition: matching.at(-1)?.position ?? null,
          hasMore: false,
          earlierPosition: null,
        },
      });
    };

    const incLines = yield* runShow(
      baseDir,
      ["--view", "trace", "--after-position", "0", "--json", threadId],
      call,
    );
    const incParsed = JSON.parse(incLines.at(-1) ?? "{}") as ThreadShowViewJsonOutput;
    assert.deepStrictEqual(
      incParsed.items.map((item) => ({
        position: item.position,
        itemId: item.itemId,
        status: item.status,
      })),
      [
        { position: 1, itemId: "inc-1", status: "completed" },
        { position: 2, itemId: "inc-2", status: "pending" },
      ],
    );
    assert.strictEqual(incParsed.items[0]?.text, longBody);

    const emptyLines = yield* runShow(
      baseDir,
      ["--view", "trace", "--after-position", "2", "--json", threadId],
      call,
    );
    const emptyParsed = JSON.parse(emptyLines.at(-1) ?? "{}") as ThreadShowViewJsonOutput;
    assert.deepStrictEqual(emptyParsed.items, []);

    const singleLines = yield* runShow(
      baseDir,
      ["--view", "trace", "--item-id", "inc-1", "--json", threadId],
      call,
    );
    const singleParsed = JSON.parse(singleLines.at(-1) ?? "{}") as ThreadShowViewJsonOutput;
    assert.lengthOf(singleParsed.items, 1);
    assert.strictEqual(singleParsed.items[0]?.position, 1);
    assert.strictEqual(singleParsed.items[0]?.itemId, "inc-1");
    assert.strictEqual(singleParsed.items[0]?.text, longBody);

    const missingLines = yield* runShow(
      baseDir,
      ["--view", "trace", "--item-id", "missing-id", "--json", threadId],
      call,
    );
    const missingParsed = JSON.parse(missingLines.at(-1) ?? "{}") as ThreadShowViewJsonOutput;
    assert.deepStrictEqual(missingParsed.items, []);

    const conflictExit = yield* Effect.exit(
      runShow(baseDir, ["--view", "trace", "--item-id", "inc-1", "--all", threadId], call),
    );
    assert.isTrue(conflictExit._tag === "Failure");
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  ),
);
