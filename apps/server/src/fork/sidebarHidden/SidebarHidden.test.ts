import { assert, describe, it } from "@effect/vitest";
import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import { HIDDEN_THREAD_TAG, isHiddenThread } from "@t3tools/contracts/fork/sidebarHidden";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { toShellApplicationEvent } from "../../orchestration-v2/ShellStream.ts";
import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import type { CommandBuilder } from "../../../testkit/story/ThreadCommands.ts";
import { initialForkThreadTags, resolveInitialThreadHidden } from "./SidebarHidden.ts";

const makeCustomCommand = (
  threadId: ThreadId,
  label: string,
  build: (
    ctx: Parameters<Extract<CommandBuilder, { peerId?: undefined }>["build"]>[0],
    id: ThreadId,
  ) => OrchestrationV2Command,
): CommandBuilder => ({
  _tag: "CommandBuilder",
  label,
  threadId,
  build: (ctx, resolvedId) => Effect.succeed(build(ctx, resolvedId)),
});

const createThreadWith = (
  threadId: ThreadId,
  options: {
    readonly createdBy: "user" | "agent";
    readonly hidden?: boolean;
  },
): CommandBuilder =>
  makeCustomCommand(threadId, `create(${options.createdBy})`, (ctx, resolvedId) => ({
    type: "thread.create",
    createdBy: options.createdBy,
    creationSource: options.createdBy === "agent" ? "mcp" : "web",
    commandId: ctx.nextCommandId("create"),
    threadId: resolvedId,
    projectId: ctx.defaultProjectId,
    title: `Thread ${resolvedId}`,
    modelSelection: ctx.defaultModel,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(options.hidden === undefined ? {} : { hidden: options.hidden }),
  }));

const setHiddenTag = (threadId: ThreadId, tagged: boolean): CommandBuilder =>
  makeCustomCommand(threadId, tagged ? "hide" : "unhide", (ctx, resolvedId) => ({
    type: "thread.tag.set",
    commandId: ctx.nextCommandId(tagged ? "hide" : "unhide"),
    threadId: resolvedId,
    tag: HIDDEN_THREAD_TAG,
    tagged,
  }));

const pinThread = (threadId: ThreadId, orderKey?: string): CommandBuilder =>
  makeCustomCommand(threadId, "pin", (ctx, resolvedId) => ({
    type: "thread.pin",
    commandId: ctx.nextCommandId("pin"),
    threadId: resolvedId,
    ...(orderKey === undefined ? {} : { orderKey }),
  }));

const snoozeThread = (threadId: ThreadId, snoozedUntil: string): CommandBuilder =>
  makeCustomCommand(threadId, "snooze", (ctx, resolvedId) => ({
    type: "thread.snooze",
    commandId: ctx.nextCommandId("snooze"),
    threadId: resolvedId,
    snoozedUntil: IsoDateTime.make(snoozedUntil),
  }));

describe("fork/sidebarHidden unit helpers", () => {
  it("defaults hidden to true for agents and false for users unless explicitly overridden", () => {
    assert.isFalse(resolveInitialThreadHidden({ createdBy: "user" }));
    assert.isTrue(resolveInitialThreadHidden({ createdBy: "user", hidden: true }));
    assert.isTrue(resolveInitialThreadHidden({ createdBy: "agent" }));
    assert.isFalse(resolveInitialThreadHidden({ createdBy: "agent", hidden: false }));

    assert.deepEqual(initialForkThreadTags({ createdBy: "user" }), {});
    assert.deepEqual(initialForkThreadTags({ createdBy: "user", hidden: true }), {
      tags: [HIDDEN_THREAD_TAG],
    });
    assert.deepEqual(initialForkThreadTags({ createdBy: "agent" }), {
      tags: [HIDDEN_THREAD_TAG],
    });
    assert.deepEqual(initialForkThreadTags({ createdBy: "agent", hidden: false }), {});
  });

  it("acknowledges thread.tags-updated in ShellStream", () => {
    const shellEvent = toShellApplicationEvent({
      sequence: 42,
      event: {
        type: "thread.tags-updated",
        threadId: ThreadId.make("thread-tag-ack"),
      },
    } as Parameters<typeof toShellApplicationEvent>[0]);
    assert.deepEqual(shellEvent, {
      sequence: 42,
      event: { threadId: ThreadId.make("thread-tag-ack") },
      acknowledgesCommand: true,
    });
  });
});

describe("fork/sidebarHidden orchestrator transitions", () => {
  it.effect(
    "defaults agent threads to t3:hidden, allows opt-out, and keeps t3:hidden sticky across runs",
    () => {
      const story = Story.make({ name: "sidebar-hidden-create-and-sticky" });
      const agentDefault = Thread.ref("agent-default");
      const agentVisible = Thread.ref("agent-visible");
      const userHidden = Thread.ref("user-hidden");

      return story(
        Story.when(createThreadWith(agentDefault, { createdBy: "agent" })),
        Story.projection(agentDefault, (p) => {
          assert.isTrue(isHiddenThread(p.thread));
        }),

        Story.when(createThreadWith(agentVisible, { createdBy: "agent", hidden: false })),
        Story.projection(agentVisible, (p) => {
          assert.isFalse(isHiddenThread(p.thread));
        }),

        Story.when(createThreadWith(userHidden, { createdBy: "user", hidden: true })),
        Story.projection(userHidden, (p) => {
          assert.deepEqual(p.thread.tags, [HIDDEN_THREAD_TAG]);
        }),

        // Dispatching a message and completing a turn keeps t3:hidden intact.
        Story.when(Thread.send(agentDefault, "background work")),
        Story.turnStarts(agentDefault, "background work"),
        Story.emit(Provider.turnCompleted(agentDefault)),
        Story.projection(agentDefault, (p) => {
          assert.isTrue(isHiddenThread(p.thread));
        }),
      );
    },
  );

  it.effect(
    "atomically clears pin/snooze on hide, strips t3:hidden on pin, and clears legacy settled on unhide",
    () => {
      const story = Story.make({ name: "sidebar-hidden-transitions" });
      const t1 = Thread.ref("hidden-transitions");

      return story(
        Story.when(createThreadWith(t1, { createdBy: "user" })),
        Story.when(pinThread(t1, "a0")),
        Story.when(snoozeThread(t1, "2099-01-01T00:00:00.000Z")),
        Story.projection(t1, (p) => {
          assert.isNotNull(p.thread.pinnedAt);
          assert.isNotNull(p.thread.snoozedUntil);
        }),

        // Hiding clears pin and snooze atomically while preserving updatedAt. Only the first of
        // two Hides dates it, so a later tag change cannot dismiss a newer result.
        Story.advance("5 minutes"),
        Story.when(setHiddenTag(t1, true)),
        Story.advance("5 minutes"),
        Story.when(setHiddenTag(t1, true)),
        Story.projection(t1, (p) => {
          assert.isTrue(isHiddenThread(p.thread));
          assert.strictEqual(
            DateTime.toEpochMillis(p.thread.lastHiddenAt!) -
              DateTime.toEpochMillis(p.thread.createdAt),
            5 * 60_000,
          );
          assert.isNull(p.thread.pinnedAt);
          assert.isNull(p.thread.pinOrderKey);
          assert.isNull(p.thread.snoozedUntil);
          assert.isNull(p.thread.snoozedAt);
          assert.strictEqual(
            DateTime.toEpochMillis(p.thread.updatedAt),
            DateTime.toEpochMillis(p.thread.createdAt),
          );
        }),

        // Pinning a hidden thread atomically strips t3:hidden.
        Story.when(pinThread(t1, "a1")),
        Story.projection(t1, (p) => {
          assert.isFalse(isHiddenThread(p.thread));
          assert.isNotNull(p.thread.pinnedAt);
        }),

        // Settling then unhiding clears legacy settledOverride: "settled".
        Story.when(Thread.settle(t1)),
        Story.projection(t1, (p) => {
          assert.strictEqual(p.thread.settledOverride, "settled");
        }),
        Story.when(setHiddenTag(t1, false)),
        Story.projection(t1, (p) => {
          assert.isFalse(isHiddenThread(p.thread));
          assert.strictEqual(p.thread.settledOverride, "active");
          assert.isNull(p.thread.settledAt);
          assert.isNotNull(p.thread.unsettledAt);
        }),
      );
    },
  );

  it.effect("Un-settle unhides a thread, for clients without a Hidden list", () => {
    const story = Story.make({ name: "sidebar-hidden-unsettle" });
    const t1 = Thread.ref("hidden-unsettle");
    const unsettle = makeCustomCommand(t1, "unsettle", (ctx, resolvedId) => ({
      type: "thread.unsettle",
      commandId: ctx.nextCommandId("unsettle"),
      threadId: resolvedId,
      reason: "user",
    }));

    return story(
      Story.when(createThreadWith(t1, { createdBy: "user" })),
      Story.when(setHiddenTag(t1, true)),
      Story.when(unsettle),
      Story.projection(t1, (p) => assert.isFalse(isHiddenThread(p.thread))),

      // Hidden on the web while already un-settled: bringing it back still moves it to the top.
      Story.when(setHiddenTag(t1, true)),
      Story.advance("5 minutes"),
      Story.when(unsettle),
      Story.projection(t1, (p) => {
        assert.isFalse(isHiddenThread(p.thread));
        assert.isTrue(
          DateTime.toEpochMillis(p.thread.unsettledAt!) -
            DateTime.toEpochMillis(p.thread.createdAt) >=
            300_000,
        );
      }),
    );
  });
});
