import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../../testkit/story/Story.ts";
import { projectionOf } from "../../../testkit/story/ThreadCommands.ts";

describe("Command completion notice steering", () => {
  const noReceipts = Story.make({ name: "command-notice-no-receipts" });
  const receipts = Story.make({
    name: "command-notice-receipts",
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
  });
  const interruptingSteer = Story.make({
    name: "command-notice-interrupting-steer",
    providers: {
      cursor: {
        driver: "cursor",
        reportsSteerAcceptance: true,
        capabilities: {
          turns: { supportsActiveSteering: true, activeSteeringInterruptsTools: true },
        },
      },
    },
  });

  const thread = Thread.ref("worker");
  const commandNotice = (text = "Background job job_1 completed (exit 0)") =>
    Thread.queue(thread, text, {
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "command" },
        outcome: "completed",
        summary: 'Command "unit-tests" finished (exit 0)',
      },
    });

  it.effect(
    "steers a background command notice into a running turn without starting a new run",
    () =>
      receipts(
        Story.runningTurn(thread, "investigate"),
        Story.when(commandNotice()),
        Story.call(Provider.steerTurn, {
          threadId: thread,
          text: "Background job job_1 completed (exit 0)",
          requeuedIfUnread: true,
        }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(thread, { status: "completed" })),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed"]),
      ),
  );

  it.effect("a follow-up task's notice waits for its own turn while another follow-up runs", () => {
    const child = Thread.ref("child");
    return receipts(
      Story.runningTurn(thread, "delegate the work"),
      Story.when(Thread.delegate(thread, "original task", { as: child })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(thread)),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(thread),
      Story.when(Thread.send(child, "first follow-up")),
      Story.turnStarts(child, "first follow-up"),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.steerTurn, { threadId: thread }),
      Story.succeed(Provider.steerTurn),
      Story.when(Thread.send(child, "second follow-up")),
      Story.turnStarts(child, "second follow-up"),
      Story.when({
        _tag: "CommandBuilder",
        label: "notice for the first follow-up",
        threadId: child,
        build: Effect.fnUntraced(function* (ctx, tid) {
          const { runs } = yield* projectionOf(ctx.orchestrator, tid);
          return yield* Thread.queue(child, "Background job job_1 completed (exit 0)", {
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "command" },
              outcome: "completed",
              summary: 'Command "unit-tests" finished (exit 0)',
              sourceRunId: runs.at(-2)!.id,
            },
          }).build(ctx, tid, tid);
        }),
      }),
      Story.runs(child, ["completed", "completed", "running", "queued"]),
    );
  });

  it.effect("starts a new turn when a background command notice arrives after the turn ends", () =>
    receipts(
      Story.runningTurn(thread, "investigate"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(commandNotice()),
      Story.turnStarts(thread, "Background job job_1 completed (exit 0)"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "completed"]),
    ),
  );

  it.effect("queues a background command notice while waiting on a pending runtime request", () =>
    receipts(
      Story.runningTurn(thread, "investigate"),
      Story.emit(Provider.approvalRequest(thread, { id: "req-approval-1" })),
      Story.when(commandNotice()),
      Story.runs(thread, ["running", "queued"]),
    ),
  );

  it.effect("queues a background command notice when active steering interrupts tools", () =>
    interruptingSteer(
      Story.runningTurn(thread, "investigate"),
      Story.when(commandNotice()),
      Story.runs(thread, ["running", "queued"]),
    ),
  );

  it.effect("queues a background command notice when the provider lacks steer receipts", () =>
    noReceipts(
      Story.runningTurn(thread, "investigate"),
      Story.when(commandNotice()),
      Story.runs(thread, ["running", "queued"]),
    ),
  );

  it.effect(
    "requeues an unread background command steer once on providers with steer receipts",
    () =>
      receipts(
        Story.runningTurn(thread, "investigate"),
        Story.when(commandNotice()),
        Story.call(Provider.steerTurn, {
          threadId: thread,
          text: "Background job job_1 completed (exit 0)",
          requeuedIfUnread: true,
        }),
        Story.emit(Provider.steerUpdated(thread, { status: "cancelled" })),
        Story.fail(Provider.steerTurn, Provider.steerError("delivery failed")),
        Story.projection(thread, (p) => {
          assert.equal(p.turnItems.find((item) => item.type === "notification")?.status, "pending");
        }),
        Story.emit(Provider.turnCompleted(thread)),
        Story.advance("1 second"),
        Story.turnStarts(thread, "Background job job_1 completed (exit 0)"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["completed", "completed"]),
        Story.projection(thread, (p) => {
          assert.lengthOf(
            p.messages.filter((message) => message.notification !== undefined),
            1,
          );
        }),
      ),
  );
});
