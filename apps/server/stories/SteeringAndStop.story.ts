import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  IsoDateTime,
  RunAttemptId,
  RuntimeRequestId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import { projectionOf } from "../testkit/story/ThreadCommands.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { createLiveVoiceContextRecord } from "@t3tools/shared/fork/liveVoicePrompt";
import * as DateTime from "effect/DateTime";

describe("Spec: Steering & Completion Races", () => {
  const story = Story.make({ name: "steering-completion" });

  const askQuestion = (thread: Parameters<typeof Provider.userInputRequest>[0]) =>
    Story.emit(
      Provider.userInputRequest(thread, {
        id: "question",
        responseMode: "message",
        questions: [{ id: "q", header: "Confirm", question: "Continue?", options: [] }],
      }),
    );

  const caller = Thread.ref("launcher");
  const launchNotice = (outcome: "completed" | "failed" | "cancelled") =>
    Thread.queue(caller, `launch ${outcome}`, {
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: { kind: "system", launchedThreadId: Thread.ref("launched") },
        outcome,
        summary: `Launched thread ${outcome}`,
      },
    });

  // Launch notices are steered only into sessions whose steer receipts prove the model read them.
  const receipts = Story.make({
    name: "launch-receipts",
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
  });

  it.effect("[#59277] steers launch completions while other system notices stay queued", () =>
    receipts(
      Story.runningTurn(caller, "coordinate"),
      Story.when(
        Thread.queue(caller, "other notice", {
          createdBy: "agent",
          creationSource: "server",
          notification: { source: { kind: "system" }, outcome: "completed", summary: "Done" },
        }),
        launchNotice("completed"),
      ),
      Story.call(Provider.steerTurn, {
        threadId: caller,
        text: "launch completed",
      }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(caller, { status: "completed" })),
      Story.emit(Provider.turnCompleted(caller)),
      Story.turnStarts(caller, "other notice"),
      Story.emit(Provider.turnCompleted(caller)),
      Story.runs(caller, ["completed", "completed"]),
    ),
  );

  it.effect("queues a launch notice for a provider without steer receipts", () =>
    story(
      Story.runningTurn(caller, "coordinate"),
      Story.when(launchNotice("completed")),
      Story.runs(caller, ["running", "queued"]),
    ),
  );

  it.effect("awaits only launch notices from a provider that reports only their reads", () => {
    const noticeReads = Story.make({
      name: "launch-notice-reads",
      providers: { codex: { driver: "codex", reportsLaunchNoticeReads: true } },
    });
    return noticeReads(
      Story.runningTurn(caller, "coordinate"),
      Story.when(Thread.steer(caller, "also this")),
      Story.call(Provider.steerTurn, { threadId: caller, text: "also this" }),
      Story.succeed(Provider.steerTurn),
      Story.when(launchNotice("completed")),
      Story.call(Provider.steerTurn, { threadId: caller, text: "launch completed" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(caller)),
      // Only the unread notice is sent again; the user's steer never waited for a receipt.
      Story.turnStarts(caller, "launch completed"),
      Story.emit(Provider.turnCompleted(caller)),
      Story.runs(caller, ["completed", "completed"]),
    );
  });

  it.effect(
    "awaits background command notices from a provider that reports only launch-notice reads",
    () => {
      const noticeReads = Story.make({
        name: "command-notice-reads",
        providers: { codex: { driver: "codex", reportsLaunchNoticeReads: true } },
      });
      return noticeReads(
        Story.runningTurn(caller, "coordinate"),
        Story.when(
          Thread.queue(caller, "command completed", {
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "command" },
              outcome: "completed",
              summary: "Background command completed",
            },
          }),
        ),
        Story.call(Provider.steerTurn, { threadId: caller, text: "command completed" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(caller)),
        // Unread background command notice is requeued and sent as the next turn.
        Story.turnStarts(caller, "command completed"),
        Story.emit(Provider.turnCompleted(caller)),
        Story.runs(caller, ["completed", "completed"]),
      );
    },
  );

  it.effect("sends a launch notice the provider refused as the next turn, once", () =>
    receipts(
      Story.runningTurn(caller, "coordinate"),
      Story.when(launchNotice("failed")),
      Story.call(Provider.steerTurn, { threadId: caller, text: "launch failed" }),
      // The adapters report an automatic steer they could not submit as dropped unread.
      Story.emit(Provider.steerUpdated(caller, { status: "cancelled" })),
      Story.fail(Provider.steerTurn, Provider.steerError("delivery failed")),
      // Still unread, so a restart before the follow-up commits finds it.
      Story.projection(caller, (p) => {
        assert.equal(p.turnItems.find((item) => item.type === "notification")?.status, "pending");
      }),
      Story.emit(Provider.turnCompleted(caller)),
      Story.advance("1 second"),
      Story.turnStarts(caller, "launch failed"),
      Story.emit(Provider.turnCompleted(caller)),
      Story.runs(caller, ["completed", "completed"]),
      Story.projection(caller, (p) => {
        assert.lengthOf(
          p.messages.filter((message) => message.notification !== undefined),
          1,
        );
        assert.equal(p.turnItems.find((item) => item.type === "notification")?.outcome, "failed");
      }),
    ),
  );

  for (const receipt of ["pending", "cancelled"] as const) {
    it.effect(`holds a launch notice the provider reported ${receipt} across Stop`, () =>
      receipts(
        Story.runningTurn(caller, "coordinate"),
        Story.when(launchNotice("completed")),
        Story.call(Provider.steerTurn, { threadId: caller }),
        Story.emit(Provider.steerUpdated(caller, { status: "pending" })),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(caller, { status: receipt })),
        Story.projection(caller, (p) => {
          assert.equal(p.turnItems.find((item) => item.type === "notification")?.status, "pending");
        }),
        Story.when(Thread.stop(caller)),
        Story.turnInterrupts(caller),
        Story.runs(caller, ["interrupted", "queued:held"]),
        Story.when(Thread.resumeQueue(caller)),
        Story.turnStarts(caller, "launch completed"),
        Story.emit(Provider.turnCompleted(caller)),
        Story.runs(caller, ["interrupted", "completed"]),
      ),
    );
  }

  it.effect("keeps later steers behind a launch notice the provider dropped mid-turn", () =>
    receipts(
      Story.runningTurn(caller, "coordinate"),
      Story.when(launchNotice("completed")),
      Story.call(Provider.steerTurn, { threadId: caller }),
      Story.emit(Provider.steerUpdated(caller, { status: "pending" })),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(caller, { status: "cancelled" })),

      Story.when(Thread.steer(caller, "later user steer")),
      Story.runs(caller, ["running", "queued"]),

      Story.emit(Provider.turnCompleted(caller)),
      Story.turnStarts(caller, "launch completed"),
      Story.call(Provider.steerTurn, { threadId: caller, text: "later user steer" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(caller, { status: "completed" })),
      Story.emit(Provider.turnCompleted(caller)),
      Story.runs(caller, ["completed", "cancelled", "completed"]),
    ),
  );

  it.effect("never interrupts tools to report a launch completion", () => {
    const interrupting = Story.make({
      name: "interrupting-steer",
      providers: {
        codex: {
          driver: "codex",
          reportsSteerAcceptance: true,
          capabilities: { turns: { activeSteeringInterruptsTools: true } },
        },
      },
    });
    return interrupting(
      Story.runningTurn(caller, "coordinate"),
      Story.when(launchNotice("completed")),
      Story.runs(caller, ["running", "queued"]),
    );
  });

  it.effect(
    "promotes a steering message to the next run when completion wins during delivery",
    () => {
      const t1 = Thread.ref("steer-race-delivery");
      return story(
        Story.runningTurn(t1, "first"),

        // User steers while turn 1 is running; steerTurn suspends at the provider boundary.
        Story.when(Thread.steer(t1, "follow-up")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "follow-up" }),

        // Before steerTurn responds, turn 1 finishes and the provider rejects the late steer.
        Story.emit(Provider.turnCompleted(t1)),
        Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),

        // Server automatically starts a fresh run for the steering message.
        Story.turnStarts(t1, "follow-up"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect("[PR #67574] queues an answer to an async question while Stop is in flight", () => {
    const stopping = Thread.ref("answer-question-stopping");
    const held = Thread.ref("answer-question-held");
    return story(
      Story.runningTurn(stopping, "first"),
      askQuestion(stopping),
      Story.when(Thread.stop(stopping)),
      Story.call(Provider.interruptTurn, { threadId: stopping }),
      Story.when(Thread.respond(stopping, "question", { answers: { q: "Yes" } })),
      Story.runs(stopping, ["running", "queued"]),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(stopping)),
      Story.turnStarts(stopping, /Continue\?\nYes/),
      Story.runs(stopping, ["interrupted", "running"]),

      Story.runningTurn(held, "first"),
      askQuestion(held),
      Story.when(Thread.queue(held, "already queued")),
      Story.when(Thread.stop(held)),
      Story.call(Provider.interruptTurn, { threadId: held }),
      Story.when(Thread.respond(held, "question", { answers: { q: "Yes" } })),
      Story.runs(held, ["running", "queued:held", "queued:held"]),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(held)),
      Story.runs(held, ["interrupted", "queued:held", "queued:held"]),
    );
  });

  for (const reportsSteerAcceptance of [true, false]) {
    const session = Story.make({
      name: "unanswered-steer",
      providers: { codex: { driver: "codex", reportsSteerAcceptance } },
    });
    const suffix = reportsSteerAcceptance ? "with receipts" : "without receipts";

    const lost = Provider.interruptError("disconnected");
    for (const [ending, ends, held] of [
      ["completed", (t: typeof caller) => [Story.emit(Provider.turnCompleted(t))], false],
      ["interrupted", (t: typeof caller) => [Story.emit(Provider.turnInterrupted(t))], true],
      [
        "failed",
        (t: typeof caller) => [Story.emit(Provider.turnFailed(t, { message: "disconnected" }))],
        true,
      ],
      [
        "lost",
        (t: typeof caller) => [
          Story.emit(Provider.streamFailed(t, { cause: "disconnected" })),
          Story.call(Provider.interruptTurn, { threadId: t }),
          Story.fail(Provider.interruptTurn, lost),
        ],
        true,
      ],
    ] as const) {
      it.effect(
        `sends a steer that its ${ending} turn never answered before later ones ${suffix}`,
        () => {
          const t1 = Thread.ref("unanswered-steer");
          return session(
            Story.runningTurn(t1, "first"),
            Story.when(Thread.steer(t1, "follow-up")),
            Story.call(Provider.steerTurn, { threadId: t1, text: "follow-up" }),
            ...ends(t1),

            Story.when(Thread.send(t1, "next")),
            Story.advance("10 seconds"),
            Story.turnStarts(t1, /follow-up$/),
            ...(held
              ? [
                  Story.call(Provider.steerTurn, { threadId: t1, text: "next" }),
                  Story.succeed(Provider.steerTurn),
                ]
              : [Story.emit(Provider.turnCompleted(t1)), Story.turnStarts(t1, "next")]),
          );
        },
      );
    }

    it.effect(`holds a steer that a stopped turn never answered ${suffix}`, () => {
      const t1 = Thread.ref("stopped-unanswered-steer");
      return session(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.steer(t1, "follow-up")),
        Story.call(Provider.steerTurn, { threadId: t1 }),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),
        Story.advance("10 seconds"),
        Story.runs(t1, ["interrupted", "queued:held"]),
        Story.when(Thread.resumeQueue(t1)),
        Story.turnStarts(t1, "follow-up"),
        Story.runs(t1, ["interrupted", "running"]),
      );
    });
  }

  it.effect("keeps the queue held when a steer fails after Stop and provider completion", () => {
    const t1 = Thread.ref("stop-before-steer-failure");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "later")),
      Story.when(Thread.steer(t1, "redirect")),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnCompleted(t1)),
      Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
      Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),
    );
  });

  it.effect.each([
    {
      steer: "the provider refused",
      outcome: (t1: Parameters<typeof Provider.turnCompleted>[0]) => [
        Story.emit(Provider.turnCompleted(t1)),
        Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
      ],
    },
    {
      steer: "the provider refused after reporting the turn interrupted",
      outcome: (t1: Parameters<typeof Provider.turnCompleted>[0]) => [
        Story.emit(Provider.turnInterrupted(t1)),
        Story.fail(Provider.steerTurn, Provider.steerError("turn already interrupted")),
      ],
    },
    {
      steer: "the provider never answered",
      outcome: () => [Story.advance("2 seconds")],
    },
  ])("[#70902] Stop holds a steer $steer as queued:held for resend", ({ outcome }) => {
    const t1 = Thread.ref("stop-refused-steer-visible");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "redirect")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "redirect" }),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      ...outcome(t1),
      Story.runs(t1, ["interrupted", "queued:held"]),
      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "redirect"),
    );
  });

  it.effect(
    "queues a steering message until turn completion when the provider declines steering",
    () => {
      const t1 = Thread.ref("steer-declined");
      return story(
        Story.runningTurn(t1, "first"),

        Story.when(Thread.steer(t1, "second")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "second" }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),

        // Still on turn 1 while running, with the declined steer queued behind it.
        Story.runs(t1, ["running", "queued"]),

        // A message that waits for its own turn does not offer the turn the steer it declined again.
        Story.when(Thread.queue(t1, "/compact", { deliveryIntent: "auto" })),
        Story.runs(t1, ["running", "queued", "queued"]),

        // Once turn 1 finishes, the queued steer starts automatically.
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "second"),
        Story.runs(t1, ["completed", "running", "queued"]),
      );
    },
  );

  it.effect("returns declined promotions to their places ahead of a newer message", () => {
    const t1 = Thread.ref("promote-declined-overlap");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),

      Story.when(Thread.promoteQueued(t1, 1)),
      Story.call(Provider.steerTurn, { threadId: t1, text: "two" }),
      Story.when(Thread.promoteQueued(t1, 0)),
      Story.when(Thread.queue(t1, "three")),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "two"),
      Story.call(Provider.steerTurn, { threadId: t1, text: "one" }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),

      ...["one", "three"].flatMap((text) => [
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, text),
      ]),
    );
  });

  it.effect("moves only the message the user moves while a promotion is in flight", () => {
    const t1 = Thread.ref("promote-declined-move");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),
      Story.when(Thread.queue(t1, "three")),
      Story.when(Thread.queue(t1, "four")),

      Story.when(Thread.promoteQueued(t1, 1)),
      Story.call(Provider.steerTurn, { threadId: t1, text: "two" }),
      // The queue shows "one", "three", "four".
      Story.when(Thread.reorderQueued(t1, 1, 0)),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),

      ...["two", "three", "one", "four"].flatMap((text) => [
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, text),
      ]),
    );
  });

  it.effect("keeps an earlier declined promotion ahead of a later promoted command", () => {
    const t1 = Thread.ref("promote-declined-command-priority");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),
      Story.when(Thread.queue(t1, "/help")),

      Story.when(Thread.promoteQueued(t1, 0)),
      Story.call(Provider.steerTurn, { threadId: t1, text: "one" }),
      // Promoting a command moves it to the front of next-turn messages while "one" stays ahead in now.
      Story.when(Thread.promoteQueued(t1, 1)),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),

      ...["one", "/help", "two"].flatMap((text) => [
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, text),
      ]),
    );
  });

  it.effect(
    "keeps a declined ordinary steer ahead of later queued messages after a reorder",
    () => {
      const t1 = Thread.ref("ordinary-steer-declined-after-reorder");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "one")),
        Story.when(Thread.steer(t1, "steer")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "steer" }),
        Story.when(Thread.queue(t1, "two")),
        Story.when(Thread.queue(t1, "three")),
        // Moving "three" before "two" leaves "steer" ahead of the queued messages.
        Story.when(Thread.reorderQueued(t1, 2, 1)),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),

        ...["steer", "one", "three", "two"].flatMap((text) => [
          Story.emit(Provider.turnCompleted(t1)),
          Story.turnStarts(t1, text),
        ]),
      );
    },
  );

  it.effect(
    "queues a steering message when the provider supports neither native steering nor interrupt-restart",
    () => {
      const noSteerStory = Story.make({
        name: "no-native-steer",
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              turns: {
                supportsActiveSteering: false,
                supportsSteeringByInterruptRestart: false,
              },
            },
          },
        },
      });
      const t1 = Thread.ref("no-steer");
      return noSteerStory(
        Story.runningTurn(t1, "first"),

        // No steerTurn or interruptTurn call is made; the message queues directly behind the active turn.
        Story.when(Thread.steer(t1, "queued-instead")),
        Story.runs(t1, ["running", "queued"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "queued-instead"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect(
    "restarts the active turn when native steering is unsupported but interrupt-restart is",
    () => {
      const restartStory = Story.make({
        name: "steer-interrupt-restart",
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              turns: {
                supportsActiveSteering: false,
                supportsSteeringByInterruptRestart: true,
              },
            },
          },
        },
      });
      const t1 = Thread.ref("steer-restart");
      return restartStory(
        Story.runningTurn(t1, "first"),

        Story.when(Thread.steer(t1, "redirect")),
        Story.turnInterrupts(t1),
        Story.turnStarts(t1, "redirect"),
        Story.runs(t1, ["running"]),
      );
    },
  );

  it.effect(
    "[#1468] restarts a starting turn once steerable for explicit steers while auto sends keep queuing",
    () => {
      const restartStory = Story.make({
        name: "deferred-steer-interrupt-restart",
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              turns: {
                supportsActiveSteering: false,
                supportsSteeringByInterruptRestart: true,
              },
            },
          },
        },
      });
      const explicit = Thread.ref("deferred-explicit-steer");
      const promoted = Thread.ref("deferred-promoted-steer");
      const automatic = Thread.ref("deferred-auto-send");
      return restartStory(
        Story.when(Thread.create(explicit)),
        Story.when(Thread.send(explicit, "first")),
        Story.call(Provider.startTurn, { threadId: explicit, text: "first" }),
        Story.when(Thread.steer(explicit, "redirect", { deliveryIntent: "steer" })),
        Story.runs(explicit, ["running", "queued"]),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(explicit)),
        Story.turnInterrupts(explicit),
        Story.turnStarts(explicit, "redirect"),
        Story.runs(explicit, ["running", "cancelled"]),

        Story.when(Thread.create(promoted)),
        Story.when(Thread.send(promoted, "first")),
        Story.call(Provider.startTurn, { threadId: promoted, text: "first" }),
        Story.succeed(Provider.startTurn),
        Story.when(Thread.queue(promoted, "promote-me")),
        Story.when(Thread.promoteQueued(promoted, 0)),
        Story.runs(promoted, ["running", "queued"]),
        Story.emit(Provider.turnRunning(promoted)),
        Story.turnInterrupts(promoted),
        Story.turnStarts(promoted, "promote-me"),
        Story.runs(promoted, ["running", "cancelled"]),

        Story.when(Thread.create(automatic)),
        Story.when(Thread.send(automatic, "first")),
        Story.call(Provider.startTurn, { threadId: automatic, text: "first" }),
        Story.when(Thread.send(automatic, "auto-wait", { deliveryIntent: "auto" })),
        Story.runs(automatic, ["running", "queued"]),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(automatic)),
        Story.runs(automatic, ["running", "queued"]),
        Story.emit(Provider.turnCompleted(automatic)),
        Story.turnStarts(automatic, "auto-wait"),
        Story.when(Thread.send(automatic, "auto-after-running", { deliveryIntent: "auto" })),
        Story.when(Thread.steer(automatic, "explicit-over-auto", { deliveryIntent: "steer" })),
        Story.turnInterrupts(automatic),
        Story.turnStarts(automatic, "explicit-over-auto"),
        Story.runs(automatic, ["completed", "running", "queued"]),
        Story.emit(Provider.turnCompleted(automatic)),
        Story.turnStarts(automatic, "auto-after-running"),
        Story.runs(automatic, ["completed", "completed", "running"]),
      );
    },
  );

  it.effect("drains queued messages in FIFO order after each turn completes", () => {
    const t1 = Thread.ref("fifo-queue");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "second")),
      Story.when(Thread.queue(t1, "third")),
      Story.runs(t1, ["running", "queued", "queued"]),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "second"),
      Story.runs(t1, ["completed", "running", "queued"]),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "third"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.messages.filter((m) => m.role === "user").map((m) => m.text),
          ["first", "second", "third"],
        );
      }),
    );
  });

  it.effect("starts a selected held message once and preserves the remaining queue order", () => {
    const t1 = Thread.ref("start-selected-held");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "second")),
      Story.when(Thread.queue(t1, "third")),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
      Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),

      // Explicitly start the second held message ("third"); starting it releases the hold so "second" runs next.
      Story.when(Thread.startQueued(t1, 1)),
      Story.turnStarts(t1, "third"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.turnStarts(t1, "second"),
      Story.runs(t1, ["interrupted", "completed", "running"]),
    );
  });

  it.effect("keeps a start_immediately send queued when it races an already-running turn", () => {
    const t1 = Thread.ref("send-races-running");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.send(t1, "raced-second")),
      Story.runs(t1, ["running", "queued"]),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "raced-second"),
      Story.runs(t1, ["completed", "running"]),
    );
  });

  it.effect(
    "moves a promoted message that needs its own turn to the front instead of steering",
    () => {
      const ownTurnStory = Story.make({
        name: "needs-own-turn",
        providers: {
          codex: {
            driver: "codex",
            needsOwnTurn: ({ text }) => Effect.succeed(text.startsWith("/review")),
          },
        },
      });
      const t1 = Thread.ref("promote-own-turn");
      return ownTurnStory(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "ordinary")),
        Story.when(Thread.queue(t1, "/review changes")),
        Story.runs(t1, ["running", "queued", "queued"]),

        // Promoting "/review changes" does NOT call steerTurn; it jumps ahead of "ordinary".
        Story.when(Thread.promoteQueued(t1, 1)),
        Story.runs(t1, ["running", "queued", "queued"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "/review changes"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.turnStarts(t1, "ordinary"),
        Story.runs(t1, ["completed", "completed", "running"]),
      );
    },
  );

  it.effect("only an explicit restart of the same attempt interrupts for a queued skill", () => {
    const t1 = Thread.ref("restart-skill");
    return Story.make({
      name: "restart-skill",
      providers: {
        codex: {
          driver: "codex",
          needsOwnTurn: ({ text }) => Effect.succeed(text.includes("$review")),
        },
      },
    })(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "$review changes")),
      Story.when(Thread.queue(t1, "$review tests")),
      Story.when(Thread.promoteQueued(t1)),
      Story.rejected("OrchestratorDispatchError", /Skills can't join/),
      Story.when(Thread.promoteQueued(t1, 0, { restartForSkill: RunAttemptId.make("stale") })),
      Story.rejected("OrchestratorDispatchError", /turn or queue changed/),
      Story.when(Thread.promoteQueued(t1, 1, { restartForSkill: "current" })),
      Story.rejected("OrchestratorDispatchError", /turn or queue changed/),
      Story.runs(t1, ["running", "queued", "queued"]),
      Story.when(Thread.promoteQueued(t1, 0, { restartForSkill: "current" })),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.turnStarts(t1, "$review changes"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "$review tests"),
      Story.runs(t1, ["interrupted", "completed", "running"]),
    );
  });

  it.effect("steers a promoted reply whose quoted response names a skill", () => {
    const skillStory = Story.make({
      name: "reply-quotes-skill",
      providers: {
        codex: {
          driver: "codex",
          needsOwnTurn: ({ text }) => Effect.succeed(text.includes("$review")),
        },
      },
    });
    const t1 = Thread.ref("reply-quotes-skill");
    return skillStory(
      Story.runningTurn(t1, "first"),
      Story.when(
        Thread.queue(t1, "[$review was blocked](t3-context://v1/response/response_m1) Why?"),
      ),
      Story.when(Thread.promoteQueued(t1, 0)),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect(
    "delivers approval decline with feedback to the provider and rejects responses to expired requests",
    () => {
      const t1 = Thread.ref("runtime-request-respond");
      return story(
        Story.runningTurn(t1, "run command"),
        Story.emit(Provider.approvalRequest(t1, { id: "req-decline", supportsFeedback: true })),
        Story.when(
          Thread.respond(t1, "req-decline", {
            decision: "decline",
            feedback: "Use an explicit path.",
          }),
        ),
        Story.call(Provider.respondToRuntimeRequest, {
          threadId: t1,
          requestId: RuntimeRequestId.make("req-decline"),
          decision: "decline",
          feedback: "Use an explicit path.",
        }),
        Story.succeed(Provider.respondToRuntimeRequest),

        // A pending live request expires when its session stream ends; responding afterwards is rejected.
        Story.emit(Provider.approvalRequest(t1, { id: "req-expired", supportsFeedback: true })),
        Story.emit(Provider.streamEnded(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.when(
          Thread.respond(t1, "req-expired", {
            decision: "decline",
            feedback: "Too late.",
          }),
        ),
        Story.rejected("OrchestratorDispatchError", /is expired/),
      );
    },
  );
});

describe("Spec: Thread Stop & Held Queues", () => {
  const story = Story.make({ name: "thread-stop" });

  it.effect("interrupts the active turn, holds queued runs, and clears watched PRs", () => {
    const t1 = Thread.ref("stop-holds-queue");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.watchPr(t1, 42)),
      Story.when(Thread.send(t1, "first")),
      Story.turnStarts(t1, "first"),
      Story.when(Thread.queue(t1, "second")),

      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),

      Story.runs(t1, ["interrupted", "queued:held"]),
      Story.projection(t1, (p) => {
        const watched = (p.thread.pullRequests ?? []).filter((link) => link.watch !== undefined);
        assert.deepEqual(watched, []);
      }),
    );
  });

  it.effect(
    "settles an unconfirmed stop after the 2s bound and holds a provider wake that raced it",
    () => {
      const t1 = Thread.ref("unconfirmed-stop-wake");
      return story(
        Story.runningTurn(t1, "start dev server"),
        Story.when(Thread.steer(t1, "progress?")),
        Story.call(Provider.steerTurn, { threadId: t1 }),
        Story.when(Thread.queue(t1, "follow-up")),

        // Stop commits and reaches the provider, but has not settled yet.
        Story.when(Thread.stop(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),

        // A provider wake queues while Stop is still in flight; both queued runs stay held.
        Story.when(
          Thread.queue(t1, "Background task completed.", {
            createdBy: "agent",
            creationSource: "provider",
          }),
        ),
        Story.runs(t1, ["running", "queued:held", "queued:held"]),

        // Provider accepts interruptTurn but never sends turn.terminal; 2s timeout settles it.
        Story.succeed(Provider.interruptTurn),
        Story.advance("1999 millis"),
        Story.runs(t1, ["running", "queued:held", "queued:held"]),
        Story.advance("1 millis"),
        Story.resumeQueuedRuns(),
        Story.runs(t1, ["interrupted", "queued:held", "queued:held", "queued:held"]),

        // The provider never answered the steer, so it goes out again before a new send.
        Story.advance("10 seconds"),
        Story.when(Thread.send(t1, "resume")),
        Story.turnStarts(t1, "progress?"),
        Story.call(Provider.steerTurn, { threadId: t1, text: "resume" }),
        Story.succeed(Provider.steerTurn),
      );
    },
  );

  it.effect(
    "a user message releases a held queue after Stop, while an agent message keeps it held",
    () => {
      const t1 = Thread.ref("stop-release-hold");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "held-item")),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),
        Story.runs(t1, ["interrupted", "queued:held"]),

        // An agent message runs on the idle thread without releasing the user's held queue.
        Story.when(
          Thread.queue(t1, "agent-followup", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.turnStarts(t1, /agent-followup/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["interrupted", "queued:held", "completed"]),

        // A user message runs immediately, releases the hold, and the held run follows it once done.
        Story.when(Thread.send(t1, "user-resume")),
        Story.turnStarts(t1, "user-resume"),
        Story.runs(t1, ["interrupted", "queued", "completed", "running"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "held-item"),
        Story.runs(t1, ["interrupted", "completed", "completed", "running"]),
      );
    },
  );

  it.effect(
    "reaches the provider with an answer and Stop even while a steer on the same turn is still in flight",
    () => {
      const t1 = Thread.ref("stop-overtakes-steer");
      return story(
        Story.runningTurn(t1, "first"),

        // A slow steer is suspended at the provider boundary.
        Story.when(Thread.steer(t1, "slow steer")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "slow steer" }),

        // The provider may hold the steer until the user answers, so the answer goes first,
        // past a title update queued behind that steer too.
        Story.when(Thread.updateMetadata(t1, { title: "Renamed" })),
        Story.emit(Provider.userInputRequest(t1, { id: "held-question" })),
        Story.when(Thread.respond(t1, "held-question", { answers: { q: "Yes" } })),
        Story.call(Provider.respondToRuntimeRequest, {
          threadId: t1,
          requestId: RuntimeRequestId.make("held-question"),
        }),
        Story.succeed(Provider.respondToRuntimeRequest),

        // Stop must NOT wait for steerTurn to return; interruptTurn reaches the provider immediately.
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),

        // Once the slow steer RPC eventually returns, the thread stays cleanly interrupted.
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.applyThreadTitle, { threadId: t1, title: "Renamed" }),
        Story.succeed(Provider.applyThreadTitle),
        Story.runs(t1, ["interrupted"]),
      );
    },
  );

  it.effect("interrupts active background work items and holds queued follow-ups on Stop", () => {
    const t1 = Thread.ref("stop-background-work");
    return story(
      Story.runningTurn(t1, "start server"),
      Story.emit(Provider.commandItem(t1, { id: "cmd:dev-server", command: "vp dev" })),
      Story.when(Thread.queue(t1, "next task")),

      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.advance("2 seconds"),

      Story.runs(t1, ["interrupted", "queued:held"]),
      Story.projection(t1, (p) => {
        const cmd = p.turnItems.find((item) => item.id === "cmd:dev-server");
        assert.equal(cmd?.status, "interrupted");
      }),
    );
  });

  it.effect.each(["new turn", "steering restart"] as const)(
    "[#65727] Stop interrupts earlier background work during a %s",
    (start) => {
      const thread = Thread.ref("stop-during-start");
      return story(
        Story.runningTurn(thread, "start background work"),
        ...(start === "new turn"
          ? [
              // A nested subagent can appear only in the provider's roster.
              Story.emit(
                Provider.backgroundTasks(thread, [{ taskId: "review", kind: "subagent" }]),
              ),
              Story.emit(Provider.turnCompleted(thread, { childTurnsContinue: true })),
              Story.when(Thread.send(thread, "next")),
            ]
          : [
              Story.emit(Provider.commandItem(thread, { id: "build", command: "vp build" })),
              Story.when(Thread.restart(thread, "change direction")),
              Story.turnInterrupts(thread),
            ]),
        Story.call(Provider.startTurn, { threadId: thread }),
        Story.when(Thread.stop(thread)),
        Story.call(Provider.interruptTurn, { threadId: thread, requestRuntimeRestart: true }),
        Story.runs(thread, start === "new turn" ? ["completed", "interrupted"] : ["interrupted"]),
        // A send can claim the thread before the interrupt finishes clearing older work.
        Story.when(Thread.send(thread, "follow-up")),
        Story.succeed(Provider.interruptTurn),
        Story.turnStarts(thread, /follow-up$/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.shell(thread, (shell) => assert.deepEqual(shell.pendingBackgroundTasks, [])),
      );
    },
  );

  it.effect("prevents a stopped run from delegating new tasks even after it ends", () => {
    const t1 = Thread.ref("stopped-cannot-delegate");
    return story(
      Story.runningTurn(t1, "parent work"),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),

      // A late delegated task request from the stopped run is rejected.
      Story.when(Thread.delegate(t1, "sneaky late task")),
      Story.rejected("OrchestratorDispatchError", /Parent run .* is not active/),
      Story.projection(t1, (p) => {
        assert.equal(p.subagents.length, 0);
      }),
    );
  });

  it.effect("settles a stopped run when the adapter has already lost the native turn", () => {
    const t1 = Thread.ref("stop-lost-native-turn");
    return story(
      Story.runningTurn(t1, "work"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.fail(
        Provider.interruptTurn,
        (call) =>
          new ProviderAdapter.ProviderAdapterInterruptError({
            driver: call.driver,
            providerThreadId: call.providerThreadId,
            providerTurnId: call.providerTurnId,
            cause: "Provider turn is not active.",
          }),
      ),

      Story.runs(t1, ["interrupted"]),
    );
  });

  it.effect("keeps interrupting a turn that starts after Stop until it ends", () => {
    const t1 = Thread.ref("stop-late-turn-refused");
    const refused = Story.fail(
      Provider.interruptTurn,
      (call) =>
        new ProviderAdapter.ProviderAdapterInterruptError({
          driver: call.driver,
          providerThreadId: call.providerThreadId,
          providerTurnId: call.providerTurnId,
          cause: "Provider is busy.",
        }),
    );
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "work")),
      Story.call(Provider.startTurn, { threadId: t1, text: "work" }),
      Story.succeed(Provider.startTurn),
      Story.when(Thread.stop(t1)),
      Story.runs(t1, ["interrupted"]),

      Story.emit(Provider.noWait(Provider.turnRunning(t1))),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      refused,
      Story.advance("15 seconds"),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      refused,

      // A turn that ends by itself is not asked again; an extra call fails the story.
      Story.emit(Provider.noWait(Provider.turnCompleted(t1))),
      Story.advance("15 seconds"),
      Story.runs(t1, ["interrupted"]),
    );
  });

  it.effect(
    "leaves the run running and flags Stop when the provider times out on interrupt",
    () => {
      const t1 = Thread.ref("stop-unresponsive-timeout");
      return story(
        Story.runningTurn(t1, "stuck work"),
        Story.when(Thread.stop(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.fail(
          Provider.interruptTurn,
          (call) =>
            new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
              driver: call.driver,
              providerThreadId: call.providerThreadId,
              providerTurnId: call.providerTurnId,
              timeoutMs: 10_000,
            }),
        ),

        Story.runs(t1, ["running"]),
        Story.projection(t1, (p) => {
          assert.isTrue(
            p.turnItems.some(
              (item) => item.type === "run_interrupt_request" && item.unresponsiveAt !== undefined,
            ),
          );
        }),
      );
    },
  );

  const claudeStory = Story.make({
    name: "thread-stop-claude",
    providers: { claudeAgent: { driver: "claudeAgent" } },
  });

  it.effect("settles a stopped native subagent only when the provider confirms its outcome", () => {
    const confirmedParent = Thread.ref("stop-native-confirmed-parent");
    const confirmedChild = Thread.ref("stop-native-confirmed-child");
    const unconfirmedParent = Thread.ref("stop-native-unconfirmed-parent");
    const unconfirmedChild = Thread.ref("stop-native-unconfirmed-child");
    const confirmedAt = DateTime.makeUnsafe("2026-10-19T12:00:00.000Z");

    return claudeStory(
      Story.runningTurn(confirmedParent, "spawn confirmed child"),
      Story.emit(
        Provider.nativeChild(confirmedParent, {
          child: confirmedChild,
          status: "running",
          nativeTaskId: "native-task-confirmed",
        }),
      ),
      Story.when(Thread.stopSubagent(confirmedParent, confirmedChild)),
      Story.call(Provider.stopSubagent, {
        threadId: confirmedParent,
        nativeTaskId: "native-task-confirmed",
      }),
      Story.succeed(Provider.stopSubagent, {
        status: "cancelled",
        completedAt: confirmedAt,
        result: "Stopped by Claude",
      }),
      Story.projection(confirmedParent, (p) => {
        const subagent = p.subagents[0];
        assert.equal(subagent?.status, "cancelled");
        assert.equal(subagent?.result, "Stopped by Claude");
      }),

      Story.runningTurn(unconfirmedParent, "spawn unconfirmed child"),
      Story.emit(
        Provider.nativeChild(unconfirmedParent, {
          child: unconfirmedChild,
          status: "running",
          nativeTaskId: "native-task-unconfirmed",
        }),
      ),
      Story.when(Thread.stopSubagent(unconfirmedParent, unconfirmedChild)),
      Story.call(Provider.stopSubagent, {
        threadId: unconfirmedParent,
        nativeTaskId: "native-task-unconfirmed",
      }),
      Story.succeed(Provider.stopSubagent, undefined),
      Story.projection(unconfirmedParent, (p) => {
        assert.equal(p.subagents[0]?.status, "running");
      }),
    );
  });
});

/**
 * High-consequence regression guards migrated from legacy SteeringCompletion / ThreadStop suites.
 * Each test names the exact user-visible symptom it guards against.
 */
describe("Regressions: Steering & Stop Safety", () => {
  const story = Story.make({
    name: "steering-stop-regressions",
    providers: { codex: { prefersMessageReferences: true } },
  });
  const receipts = Story.make({
    name: "steering-stop-receipts",
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
  });

  it.effect(
    "a restart delivers pending agent steers once, before the replacement, and leaves the sender free to continue",
    () => {
      const t = Thread.ref("restart-steers");
      const sender = {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: Thread.ref("worker"),
        deliveryIntent: "auto",
      } as const;
      const steer = (text: string, expected: RegExp) => [
        Story.when(Thread.send(t, text, sender)),
        Story.call(Provider.steerTurn, { threadId: t, text: expected }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t, { status: "pending" })),
      ];
      return story(
        Story.runningTurn(t, "first"),
        ...steer("update one", /update one$/),
        ...steer("long update ".repeat(200), /t3_thread_read .*"itemId":"turn-item:message:/),
        Story.when(Thread.restart(t, "replacement")),
        Story.turnInterrupts(t),
        Story.turnStarts(t, /update one$/),
        [/t3_thread_read .*"itemId":"turn-item:message:/, "replacement"].flatMap((text) => [
          Story.call(Provider.steerTurn, { threadId: t, text }),
          Story.succeed(Provider.steerTurn),
        ]),
        Story.emit(Provider.turnCompleted(t)),
        Story.runs(t, ["interrupted", "cancelled", "cancelled", "completed"]),
        Story.when(Thread.send(t, "next", sender)),
        Story.turnStarts(t, /next$/),
      );
    },
  );

  it.effect("a linked agent's queued command only holds back its own auto sends", () => {
    const target = Thread.ref("target");
    const agent = { createdBy: "agent", creationSource: "mcp", deliveryIntent: "auto" } as const;
    const sender = {
      environmentId: EnvironmentId.make("one"),
      threadId: Thread.ref("sender"),
      title: "Sender",
    };
    const send = (text: string, linkedSender = sender) =>
      Story.when(Thread.send(target, text, { ...agent, linkedSender }));
    return story(
      Story.runningTurn(target, "first"),
      send("/context"),
      send("same sender", { ...sender, title: "Renamed" }),
      Story.runs(target, ["running", "queued", "queued"]),

      send("other thread", { ...sender, threadId: Thread.ref("other") }),
      Story.call(Provider.steerTurn, { threadId: target, text: /other thread$/ }),
      Story.succeed(Provider.steerTurn),
      send("other environment", { ...sender, environmentId: EnvironmentId.make("two") }),
      Story.call(Provider.steerTurn, { threadId: target, text: /other environment$/ }),
      Story.succeed(Provider.steerTurn),

      Story.when(Thread.send(target, "/help", agent)),
      Story.when(Thread.send(target, "unknown sender", agent)),
      Story.runs(target, ["running", "queued", "queued", "queued", "queued"]),
    );
  });

  it.effect(
    "queued automatic notifications do not trip the same-sender barrier for agent auto sends",
    () => {
      const target = Thread.ref("notice-same-sender-barrier");
      const agent = { createdBy: "agent", creationSource: "mcp", deliveryIntent: "auto" } as const;
      return story(
        Story.runningTurn(target, "first"),
        Story.when(
          Thread.queue(target, "launch completed", {
            createdBy: "agent",
            creationSource: "server",
            notification: {
              source: { kind: "system", launchedThreadId: Thread.ref("launched-child") },
              outcome: "completed",
              summary: "Launched thread completed",
            },
          }),
          Thread.queue(target, "Handoff succeeded.", {
            createdBy: "agent",
            creationSource: "server",
            senderThreadId: target,
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: "Resumed thread",
            },
          }),
        ),
        Story.when(
          Thread.send(target, "scheduled check", {
            ...agent,
            scheduledTaskId: ScheduledTaskId.make("task:agent-scheduled"),
          }),
        ),
        Story.call(Provider.steerTurn, { threadId: target, text: /scheduled check$/ }),
        Story.succeed(Provider.steerTurn),
        Story.when(Thread.send(target, "same thread check", { ...agent, senderThreadId: target })),
        Story.call(Provider.steerTurn, { threadId: target, text: /same thread check$/ }),
        Story.succeed(Provider.steerTurn),
        Story.runs(target, ["running", "queued", "queued"]),
      );
    },
  );

  it.effect("[#58176] agent auto sends stop overtaking a turn queued for too long", () => {
    const target = Thread.ref("queued-turn-fairness");
    const agent = { createdBy: "agent", creationSource: "mcp", deliveryIntent: "auto" } as const;
    const from = (sender: string) => ({ ...agent, senderThreadId: Thread.ref(sender) });
    return story(
      Story.runningTurn(target, "first"),
      Story.when(
        Thread.queue(target, "next task", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: Thread.ref("lead"),
          explicitQueue: true,
        }),
      ),
      Story.when(Thread.send(target, "lead fix", from("lead"))),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.when(Thread.send(target, "worker ping", from("worker"))),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.runs(target, ["running", "queued"]),

      Story.advance("5 minutes"),
      Story.when(Thread.send(target, "late ping", from("worker"))),
      Story.when(
        Thread.steer(target, "explicit steer", { ...from("worker"), deliveryIntent: "steer" }),
      ),
      Story.call(Provider.steerTurn, { threadId: target }),
      Story.succeed(Provider.steerTurn),
      Story.runs(target, ["running", "queued", "queued"]),

      Story.emit(Provider.turnCompleted(target)),
      Story.turnStarts(target, /next task/),
      Story.emit(Provider.turnCompleted(target)),
      Story.turnStarts(target, /late ping/),
    );
  });

  it.effect("[PR #16926] refuses explicit steers after Stop and queues a composer steer", () => {
    const t1 = Thread.ref("no-steer-after-stop");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "on its way")),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Stop is already committed (interrupt in flight); explicit target-run and agent steers fail.
      Story.when(Thread.steer(t1, "too late")),
      Story.rejected("OrchestratorDispatchError", /is stopping and cannot be steered/),
      Story.when(
        Thread.send(t1, "agent too late", {
          createdBy: "agent",
          creationSource: "mcp",
          deliveryIntent: "steer",
        }),
      ),
      Story.rejected("OrchestratorDispatchError", /is stopping and cannot be steered/),

      // A user composer steer in the same window queues cleanly instead of failing.
      Story.when(Thread.send(t1, "follow up after stop", { deliveryIntent: "steer" })),
      Story.runs(t1, ["running", "queued"]),

      Story.succeed(Provider.steerTurn),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.turnStarts(t1, "follow up after stop"),
      Story.runs(t1, ["interrupted", "running"]),
    );
  });

  it.effect(
    "[PR #52085] refuses an agent steer into a turn waiting on a live user question",
    () => {
      const t1 = Thread.ref("no-agent-steer-on-question");
      return story(
        Story.runningTurn(t1, "ask user"),
        Story.emit(Provider.userInputRequest(t1, { id: "q-live" })),

        Story.when(
          Thread.steer(t1, "agent nudge", {
            createdBy: "agent",
            creationSource: "mcp",
          }),
        ),
        Story.rejected("OrchestratorSteerBlockedByQuestionError"),

        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
      );
    },
  );

  it.effect(
    "[#32891] starts a restart_active as a fresh run when the target turn finishes before interrupt",
    () => {
      const t1 = Thread.ref("restart-missed-turn");
      return story(
        Story.runningTurn(t1, "first"),

        // Turn 1 finishes right as restart_active is dispatched targeting run 1.
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.restart(t1, "fresh replacement")),

        Story.turnStarts(t1, "fresh replacement"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect(
    "[PR #16926] queues a plain send behind a stopped queue and releases the hold without dropping items",
    () => {
      const t1 = Thread.ref("plain-send-releases-stopped-queue");
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "held-first")),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),
        Story.runs(t1, ["interrupted", "queued:held"]),

        // Plain user send runs immediately, releases the hold, and held-first runs right after.
        Story.when(Thread.send(t1, "second-after-stop")),
        Story.turnStarts(t1, "second-after-stop"),
        Story.runs(t1, ["interrupted", "queued", "running"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "held-first"),
        Story.runs(t1, ["interrupted", "completed", "running"]),
      );
    },
  );

  it.effect(
    "[#49789] keeps a scheduled steer queued behind a request that lands after the scheduler's check",
    () => {
      const t1 = Thread.ref("scheduled-steer-waits-on-request");
      return story(
        Story.runningTurn(t1, "coordinate"),
        Story.emit(Provider.approvalRequest(t1, { id: "approval" })),

        // The scheduler read an idle turn, but the request now counts under the thread lock.
        Story.when(
          Thread.steer(t1, "check on the subagents", {
            scheduledTaskId: ScheduledTaskId.make("task:watchdog"),
            deliveryIntent: "auto",
            creationSource: "mcp",
          }),
        ),
        Story.runs(t1, ["running", "queued"]),

        // The next occurrence's retry leaves the copy queued, in place.
        Story.when(Thread.promoteQueued(t1, 0, { unattended: true })),
        Story.rejected("OrchestratorDispatchError", /stays queued/),
        Story.runs(t1, ["running", "queued"]),

        // Send now from a person still steers it.
        Story.when(Thread.promoteQueued(t1, 0)),
        Story.call(Provider.steerTurn, { threadId: t1 }),
        Story.succeed(Provider.steerTurn),
      );
    },
  );

  it.effect(
    "runs an unread steer before messages queued for the next turn, on its own model",
    () => {
      const t1 = Thread.ref("unread-steer-order");
      const codex = ProviderInstanceId.make("codex");
      const altModel = { instanceId: codex, model: "alt-model" };
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "before")),
        Story.when(Thread.steer(t1, "steer")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "steer" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.when(Thread.queue(t1, "after", { modelSelection: altModel })),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "steer", { model: "test-model" }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "before"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "after", { model: "alt-model" }),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect(
    "Stop holds an unread MCP steer that the provider drops, and the queue sends it",
    () => {
      const target = Thread.ref("mcp-steer-target");
      return story(
        Story.runningTurn(target, "busy work"),
        Story.when(
          Thread.steer(target, "Review the README", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: Thread.ref("mcp-steer-sender"),
          }),
        ),
        Story.call(Provider.steerTurn, { threadId: target }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(target, { status: "pending" })),

        Story.when(Thread.stop(target)),
        Story.call(Provider.interruptTurn, { threadId: target }),
        Story.succeed(Provider.interruptTurn),
        // Like Pi clearing its queue, the adapter itself reports the steer dropped.
        Story.emit(Provider.steerUpdated(target, { status: "cancelled" })),
        Story.emit(Provider.turnCompleted(target)),
        Story.runs(target, ["interrupted", "queued:held"]),

        Story.when(Thread.resumeQueue(target)),
        Story.turnStarts(target, /Review the README$/),
      );
    },
  );

  it.effect("a queue resumed during Stop sends an unread steer before later messages", () => {
    const t1 = Thread.ref("resume-during-stop");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "unread")),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
      Story.when(Thread.queue(t1, "later")),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.when(Thread.resumeQueue(t1)),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.turnStarts(t1, "unread"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "later"),
    );
  });

  it.effect("a message sent after Stop waits for the steer that was still on its way", () => {
    const t1 = Thread.ref("send-after-stop");
    return receipts(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "on its way")),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.when(Thread.send(t1, "new")),
      Story.fail(Provider.steerTurn, Provider.steerError("the turn was stopped")),
      Story.turnStarts(t1, "on its way"),
      Story.call(Provider.steerTurn, { threadId: t1, text: "new" }),
      Story.succeed(Provider.steerTurn),
    );
  });

  it.effect(
    "holds queued messages including an unread steer in order when the provider stream ends",
    () => {
      const t1 = Thread.ref("unread-steer-stream-exit");
      const codex = ProviderInstanceId.make("codex");
      const altModel = { instanceId: codex, model: "alt-model" };
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "before")),
        Story.when(Thread.steer(t1, "steer")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "steer" }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.when(Thread.queue(t1, "after", { modelSelection: altModel })),

        Story.emit(Provider.streamEnded(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.projection(t1, (p) => {
          const queued = p.runs
            .filter((run) => run.status === "queued")
            .toSorted(
              (left, right) =>
                (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
            );
          assert.deepEqual(
            queued.map((run) => [
              p.messages.find((m) => m.id === run.userMessageId)?.text,
              run.queueHeld === true,
            ]),
            [
              ["steer", true],
              ["before", true],
              ["after", true],
            ],
          );
        }),
      );
    },
  );

  it.effect("delivers speech split during a compaction before a later message, in order", () => {
    const t1 = Thread.ref("compaction-speech");
    const speak = (text: string, utteranceId: string, chunkRole: "preliminary" | "final") =>
      Story.when(
        Thread.send(t1, text, {
          deliveryIntent: "steer",
          context: {
            version: 1,
            records: [createLiveVoiceContextRecord({ utteranceId, chunkRole })],
          },
        }),
      );
    const joinsTurn = (text: RegExp) => [
      Story.call(Provider.steerTurn, { threadId: t1, text }),
      Story.succeed(Provider.steerTurn),
    ];
    return story(
      Story.runningTurn(t1, "hello"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "/compact")),
      Story.call(Provider.compactThread, { threadId: t1 }),
      Story.succeed(Provider.compactThread),
      Story.emit(Provider.turnRunning(t1)),
      speak("A1", "a", "preliminary"),
      speak("A2", "a", "final"),
      speak("B1", "b", "preliminary"),
      speak("B2", "b", "final"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /^A1/),
      Story.when(Thread.send(t1, "C", { deliveryIntent: "auto" })),
      [/^A2/, /^B1/, /^B2/, /^C/].flatMap(joinsTurn),
      Story.emit(Provider.turnCompleted(t1)),
      Story.projection(t1, (p) => assert.isFalse(p.runs.some((run) => run.status === "queued"))),
    );
  });

  it.effect("a declined first part keeps the later parts of its message out of the turn", () => {
    const t1 = Thread.ref("declined-first-part");
    return receipts(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "part one")),
      Story.when(Thread.steer(t1, "part two")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "part one" }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      Story.runs(t1, ["running", "queued", "queued"]),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "part one"),
      Story.call(Provider.steerTurn, { threadId: t1, text: "part two" }),
      Story.succeed(Provider.steerTurn),
    );
  });

  it.effect("messages sent during a compaction keep their order and their kind", () => {
    const t1 = Thread.ref("compaction-kinds");
    const agent = { createdBy: "agent", creationSource: "mcp" } as const;
    return story(
      Story.runningTurn(t1, "hello"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "/compact")),
      Story.call(Provider.compactThread, { threadId: t1 }),
      Story.succeed(Provider.compactThread),
      Story.emit(Provider.turnRunning(t1)),
      Story.when(Thread.send(t1, "/context", { ...agent, deliveryIntent: "auto" })),
      Story.when(Thread.send(t1, "after the command", { ...agent, deliveryIntent: "auto" })),
      Story.when(Thread.steer(t1, "agent steer", agent)),
      Story.when(Thread.send(t1, "user steer", { deliveryIntent: "steer" })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /agent steer$/),
      Story.call(Provider.steerTurn, { threadId: t1, text: "user steer" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(t1, { status: "completed" })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /context/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /after the command$/),
    );
  });

  it.effect("a steer sent during an automatic compaction joins the turn when it ends", () => {
    const holdsSteers = Story.make({
      name: "automatic-compaction",
      providers: {
        codex: {
          driver: "codex",
          capabilities: { turns: { activeSteeringDuringCompaction: false } },
        },
      },
    });
    const t1 = Thread.ref("automatic-compaction");
    const compaction = (status: "running" | "completed") =>
      Story.emit(
        Provider.turnItem(t1, {
          id: "automatic-compaction",
          type: "compaction",
          driver: ProviderDriverKind.make("codex"),
          status,
        }),
      );
    const joinsTurn = (text: string) => [
      Story.call(Provider.steerTurn, { threadId: t1, text }),
      Story.succeed(Provider.steerTurn),
    ];
    return holdsSteers(
      Story.runningTurn(t1, "work"),
      compaction("running"),
      Story.when(Thread.queue(t1, "queued")),
      Story.when(Thread.send(t1, "typed steer", { deliveryIntent: "steer" })),
      Story.when(Thread.send(t1, "auto send", { deliveryIntent: "auto" })),
      Story.when(Thread.queue(t1, "sent now")),
      Story.when(Thread.promoteQueued(t1, 3)),
      Story.runs(t1, ["running", "queued", "queued", "queued", "queued"]),
      compaction("completed"),
      ["typed steer", "auto send", "sent now"].flatMap(joinsTurn),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "queued"),
    );
  });

  it.effect("a steer sent during /compact with instructions waits for the command to end", () => {
    const t1 = Thread.ref("compaction-instructions");
    const compaction = (status: "running" | "completed") =>
      Story.emit(
        Provider.turnItem(t1, {
          id: "instructed-compaction",
          type: "compaction",
          driver: ProviderDriverKind.make("codex"),
          status,
        }),
      );
    return story(
      Story.runningTurn(t1, "/compact keep the plan"),
      compaction("running"),
      Story.when(Thread.send(t1, "typed steer", { deliveryIntent: "steer" })),
      compaction("completed"),
      Story.runs(t1, ["running", "queued"]),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "typed steer"),
    );
  });

  it.effect("a waiting agent message does not reach a question the turn asked meanwhile", () => {
    const t1 = Thread.ref("deferred-agent-question");
    const agent = { createdBy: "agent", creationSource: "mcp" } as const;
    return story(
      Story.runningTurn(t1, "ask user"),
      Story.when(Thread.steer(t1, "user steer")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "user steer" }),
      Story.when(Thread.steer(t1, "agent nudge", agent)),
      Story.when(
        Thread.steer(t1, "scheduled check", {
          scheduledTaskId: ScheduledTaskId.make("task:watchdog"),
          deliveryIntent: "auto",
          creationSource: "mcp",
        }),
      ),
      Story.emit(Provider.userInputRequest(t1, { id: "q-live" })),
      Story.succeed(Provider.steerTurn),
      Story.runs(t1, ["running", "queued", "queued"]),
      Story.when(Thread.queue(t1, "later")),
      Story.when(Thread.resumeQueue(t1)),
      Story.when(Thread.promoteQueued(t1, 2)),
      Story.when(Thread.send(t1, "user follow-up", { deliveryIntent: "auto" })),
      Story.runs(t1, ["running", "queued", "queued", "queued", "queued"]),
      Story.when(Thread.respond(t1, "q-live", { answers: {} })),
      Story.call(Provider.respondToRuntimeRequest, { threadId: t1 }),
      Story.succeed(Provider.respondToRuntimeRequest),
      Story.call(Provider.steerTurn, { threadId: t1, text: /agent nudge$/ }),
      Story.succeed(Provider.steerTurn),
      Story.call(Provider.steerTurn, { threadId: t1, text: "later" }),
      Story.succeed(Provider.steerTurn),
      Story.call(Provider.steerTurn, { threadId: t1, text: "user follow-up" }),
      Story.succeed(Provider.steerTurn),
      Story.runs(t1, ["running", "cancelled", "queued", "cancelled", "cancelled"]),
    );
  });

  it.effect("an agent's restart runs although an older queue is held", () => {
    const stopStart = Story.make({
      name: "restart-by-stop",
      providers: {
        codex: {
          driver: "codex",
          capabilities: { turns: { supportsSteeringByInterruptRestart: false } },
        },
      },
    });
    const t1 = Thread.ref("agent-restart-held");
    const agent = { createdBy: "agent", creationSource: "mcp" } as const;
    return stopStart(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "held")),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
      Story.when(Thread.queue(t1, "agent work", agent)),
      Story.turnStarts(t1, /agent work$/),
      Story.when(Thread.restart(t1, "agent restart", agent)),
      Story.turnInterrupts(t1),
      Story.turnStarts(t1, /agent restart$/),
      Story.runs(t1, ["interrupted", "queued:held", "interrupted", "running"]),
    );
  });

  it.effect(
    "a dropped steer keeps later steers out of the running turn until it is retried",
    () => {
      const t1 = Thread.ref("dropped-steer-blocks-later");
      return receipts(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "promoted")),
        Story.when(Thread.steer(t1, "dropped")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "dropped" }),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.steerUpdated(t1, { status: "cancelled" })),

        Story.when(Thread.promoteQueued(t1, 0)),
        Story.when(Thread.steer(t1, "later")),
        Story.runs(t1, ["running", "queued", "queued"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "dropped"),
        Story.call(Provider.steerTurn, { threadId: t1, text: "promoted" }),
        Story.succeed(Provider.steerTurn),
        Story.call(Provider.steerTurn, { threadId: t1, text: "later" }),
        Story.succeed(Provider.steerTurn),
        Story.runs(t1, ["completed", "cancelled", "cancelled", "running"]),
        Story.projection(t1, (p) => {
          const dropped = p.turnItems.find(
            (item) => item.type === "user_message" && item.text === "dropped",
          );
          assert.equal(
            dropped?.type === "user_message" ? dropped.steerDropped : undefined,
            undefined,
          );
        }),
      );
    },
  );

  it.effect("a retry receipt clears a prior dropped-steer hold so later steers proceed", () => {
    const t1 = Thread.ref("dropped-steer-retry-unblocks");
    return receipts(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "retried")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "retried" }),
      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
      Story.emit(Provider.steerUpdated(t1, { status: "cancelled" })),
      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
      Story.succeed(Provider.steerTurn),

      Story.when(Thread.steer(t1, "later")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "later" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(t1, { status: "completed" })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "retried"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });

  it.effect.each(["stop", "restart"] as const)(
    "[#1469] keeps a steer the provider never took when a %s interrupts its delivery",
    (interruption) => {
      const t1 = Thread.ref(`undelivered-steer-${interruption}`);
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.steer(t1, "on its way")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "on its way" }),
        Story.when(interruption === "stop" ? Thread.stop(t1) : Thread.restart(t1, "replacement")),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t1)),
        Story.fail(Provider.steerTurn, Provider.steerError("the turn was interrupted")),
        ...(interruption === "stop"
          ? [
              Story.runs(t1, ["interrupted", "queued:held"]),
              Story.when(Thread.resumeQueue(t1)),
              Story.turnStarts(t1, "on its way"),
            ]
          : [
              Story.turnStarts(t1, "on its way"),
              Story.call(Provider.steerTurn, { threadId: t1, text: "replacement" }),
              Story.succeed(Provider.steerTurn),
            ]),
      );
    },
  );

  it.effect(
    "[#66535] a completion reported while a stopped turn's history is checked is kept",
    () => {
      const thread = Thread.ref("stopped-history-check");
      const completed = Story.projection(thread, ({ providerTurns }) => {
        assert.equal(providerTurns[0]?.status, "completed");
        assert.isUndefined(providerTurns[0]?.promptDropped);
      });
      return Story.make({
        name: "stopped-history-check",
        providers: { codex: { scriptNativeTurnKept: true } },
      })(
        Story.runningTurn(thread, "first"),
        Story.when(Thread.stop(thread)),
        Story.call(Provider.interruptTurn, { threadId: thread }),
        Story.succeed(Provider.interruptTurn),
        Story.advance("3 seconds"),
        Story.runs(thread, ["interrupted"]),
        Story.when(Thread.send(thread, "second")),
        Story.call(Provider.nativeTurnKept, { threadId: thread }),
        Story.emit(Provider.turnCompleted(thread)),
        completed,
        Story.succeed(Provider.nativeTurnKept, false),
        completed,
        Story.turnStarts(thread, /second/),
        Story.emit(Provider.turnCompleted(thread)),
      );
    },
  );

  it.effect("[#2238] a retry receipt lets a steer go that already waits behind it", () => {
    const t1 = Thread.ref("retry-receipt-advances");
    return receipts(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "retried")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "retried" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(t1, { status: "cancelled" })),
      Story.when(Thread.steer(t1, "later")),
      Story.runs(t1, ["running", "queued"]),

      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
      Story.call(Provider.steerTurn, { threadId: t1, text: "later" }),
      Story.succeed(Provider.steerTurn),
    );
  });

  it.effect("does not send a read steer again when its delivery fails and its session ends", () => {
    const t1 = Thread.ref("read-steer-delivery-failed");
    return receipts(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "already read")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "already read" }),
      Story.fail(Provider.steerTurn, Provider.steerError("connection lost")),
      Story.emit(Provider.steerUpdated(t1, { status: "completed" })),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.emit(Provider.streamFailed(t1, { cause: "provider process exited" })),
      Story.advance("1 minute"),
      Story.runs(t1, ["interrupted"]),
    );
  });

  it.effect("does not deliver a steer again when a read receipt arrives before its retry", () => {
    const t1 = Thread.ref("read-before-steer-retry");
    return receipts(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "already read")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "already read" }),
      Story.fail(Provider.steerTurn, Provider.steerError("connection lost")),
      Story.emit(Provider.steerUpdated(t1, { status: "completed" })),
      Story.advance("1 minute"),
      Story.when(Thread.steer(t1, "later")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "later" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(t1, { status: "completed" })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
    );
  });

  it.effect("unblocks later steers when a read receipt arrives for a hanging steer request", () => {
    const t1 = Thread.ref("read-receipt-unblocks-hanging-steer");
    return receipts(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "recorded early")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "recorded early" }),
      Story.emit(Provider.steerUpdated(t1, { status: "completed" })),
      Story.when(Thread.steer(t1, "later")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "later" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(t1, { status: "completed" })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),
    );
  });

  it.effect("[#2126] archiving drops an unread steer like the rest of the queue", () => {
    const t1 = Thread.ref("archived-unread-steer");
    return receipts(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "unread")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "unread" }),
      Story.succeed(Provider.steerTurn),
      Story.when(Thread.archive(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.call(Provider.unloadThread, { threadId: t1 }),
      Story.succeed(Provider.unloadThread),
      Story.when(Thread.unarchive(t1)),
      Story.when(Thread.send(t1, "next")),
      Story.turnStarts(t1, "next"),
    );
  });

  it.effect(
    "[#66630] stopped prompts found lost one start at a time do not strand the next",
    () => {
      const thread = Thread.ref("stopped-checkpoints");
      const stop = [Story.when(Thread.stop(thread)), ...Story.turnInterrupts(thread)];
      const read = Story.call(Provider.nativeTurnKept, { threadId: thread });
      const kept = [read, Story.succeed(Provider.nativeTurnKept, true)];
      const lost = [read, Story.succeed(Provider.nativeTurnKept, false)];
      return Story.make({
        name: "stopped-checkpoints",
        providers: { codex: { scriptNativeTurnKept: true } },
      })(
        Story.runningTurn(thread, "first"),
        stop,
        Story.when(Thread.send(thread, "second")),
        kept,
        Story.turnStarts(thread, "second"),
        stop,
        Story.when(Thread.send(thread, "third")),
        kept,
        Story.turnStarts(thread, "third"),
        stop,
        Story.when(Thread.send(thread, "fourth")),
        // Each start drops one prompt and stops at the next one still in native history.
        lost,
        kept,
        lost,
        kept,
        lost,
        Story.when(Thread.queue(thread, "fifth")),
        Story.turnStarts(thread, /fourth$/),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "fifth"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runs(thread, ["interrupted", "interrupted", "interrupted", "completed", "completed"]),
      );
    },
  );

  it.effect("[#2310] keeps a question notice that a stopped turn never read", () => {
    const t1 = Thread.ref("unread-question-notice");
    return receipts(
      Story.runningTurn(t1, "first"),
      Story.when(
        Thread.queue(t1, "question notice", {
          createdBy: "agent",
          creationSource: "server",
          notification: {
            source: { kind: "delegated_task", taskIds: [] },
            outcome: "updated",
            summary: "Delegated task has a question",
          },
        }),
      ),
      Story.call(Provider.steerTurn, { threadId: t1, text: "question notice" }),
      Story.succeed(Provider.steerTurn),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "question notice"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["interrupted", "completed"]),
    );
  });

  it.effect("[#2310] returns two unread approval notices for one commit once each", () => {
    const t1 = Thread.ref("unread-approval-notices");
    const headSha = "abc1234";
    const pullRequest = { host: "github.com", repository: "pingdotgg/t3code", number: 42 };
    // The story clock starts at the epoch.
    const watchStartedAt = IsoDateTime.make("1970-01-01T00:00:00.000Z");
    const notice = (text: string) =>
      Thread.queue(t1, text, {
        createdBy: "agent",
        creationSource: "server",
        notification: {
          source: {
            kind: "monitor",
            pullRequest: { ...pullRequest, watchStartedAt, headSha },
            approvalBatch: { total: 1, lines: [`  - ${text}`] },
          },
          outcome: "updated",
          summary: "#42: checks await approval",
        },
      });
    const headRead: ReturnType<typeof Thread.watchPr> = {
      ...Thread.watchPr(t1, 42),
      label: "read the watched head",
      build: Effect.fnUntraced(function* (ctx, threadId) {
        const { thread } = yield* projectionOf(ctx.orchestrator, threadId);
        const watch = thread.pullRequests![0]!.watch!;
        return {
          type: "thread.pull-request-watch.sync" as const,
          commandId: ctx.nextCommandId("watch-sync"),
          threadId,
          ...pullRequest,
          startedAt: watchStartedAt,
          watch: { ...watch, headSha, checksPending: true },
        };
      }),
    };
    // Pull request news joins a running turn only while the thread works toward a goal.
    const goal: ReturnType<typeof Provider.backgroundTasks> = {
      ...Provider.backgroundTasks(t1, []),
      label: "goal set",
      build: Effect.fnUntraced(function* (turn, ctx) {
        const built = yield* Provider.backgroundTasks(t1, []).build(turn, ctx);
        return {
          ...built,
          events: built.events.map((event) =>
            event.type === "provider_thread.updated"
              ? {
                  ...event,
                  providerThread: {
                    ...event.providerThread,
                    goal: { objective: "ship it", status: "active" as const },
                  },
                }
              : event,
          ),
        };
      }),
    };
    return receipts(
      Story.runningTurn(t1, "first"),
      Story.emit(goal),
      Story.when(Thread.watchPr(t1, 42)),
      Story.when(headRead),
      Story.when(notice("build")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "build" }),
      Story.succeed(Provider.steerTurn),
      Story.when(notice("deploy")),
      Story.call(Provider.steerTurn, { threadId: t1, text: "deploy" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "build"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "deploy"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed"]),
    );
  });
});
