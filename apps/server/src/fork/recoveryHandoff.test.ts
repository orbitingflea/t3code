import { assert, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import * as Adapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../../testkit/story/Story.ts";
import {
  projectDomainEventForWire,
  projectThreadProjectionForWire,
} from "../orchestration-v2/WireProjection.ts";

const thread = Thread.ref("recovery");
const previousNativeThreadId = `native:codex:${thread}`;
const nativeThreadId = "replacement";
const replacement = ({ forceNewNativeThread }: Adapter.ProviderAdapterEnsureThreadInput) =>
  forceNewNativeThread ? nativeThreadId : undefined;

const resumeFailure = (cause: Error) =>
  Story.fail(
    Provider.resumeThread,
    ({ driver, providerThreadId }) =>
      new Adapter.ProviderAdapterResumeThreadError({
        driver,
        providerThreadId,
        providerSessionId: ProviderSessionId.make("original"),
        cause,
      }),
  );

it.effect.each([
  [24_000, 60_000, "inline", 1, "native_session_not_found"],
  [70_000, 0, "inline", 0, "native_session_not_found"],
  [24_000, 0, "inline", 2, "resume_failed"],
  [24_000, 60_000, "injected", 1, "native_session_lost_on_start"],
  [24_000, 0, "pending", null, "native_session_not_found"],
  [24_000, 0, "failed", null, "native_session_not_found"],
] as const)("recovery %i+%i %s %s %s", ([size, extra, status, deliveredItemCount, reason]) => {
  const question = "OLD_Q" + "x".repeat(size);
  const answer = "OLD_A" + "y".repeat(size);
  const prompt = "NEXT" + "z".repeat(extra);
  const story = Story.make({
    name: "recovery",
    providers: {
      codex: {
        scriptResumeThread: true,
        nativeThreadId: replacement,
        ...(status === "pending" ? { offerPromptBeforeSuspend: true } : {}),
        ...(status === "injected"
          ? {
              injectHistory: ({ messages }) => {
                assert.deepEqual(
                  messages.map((item) => item.text),
                  [question],
                );
                return Effect.succeed(true);
              },
            }
          : {}),
      },
    },
  });
  const fallback =
    reason === "native_session_lost_on_start"
      ? [
          Story.succeed(Provider.resumeThread),
          Story.call(Provider.startTurn, { threadId: thread, text: prompt }),
          Story.fail(Provider.startTurn, Provider.startError({ _tag: "AcpTransportError" })),
        ]
      : resumeFailure(
          reason === "resume_failed"
            ? new Error("configuration")
            : new CodexErrors.CodexAppServerRequestError({
                method: "thread/resume",
                code: -32600,
                errorMessage: `thread not found: ${previousNativeThreadId}`,
              }),
        );
  const text =
    status === "injected"
      ? prompt
      : deliveredItemCount === 0
        ? /^(?!.*OLD_[QA]).*NEXT/s
        : deliveredItemCount === 1
          ? /^(?!.*OLD_A).*OLD_Q.*NEXT/s
          : /OLD_Q.*OLD_A.*NEXT/s;
  const recovery = {
    previousNativeThreadId,
    nativeThreadId,
    reason,
    status,
    ...(deliveredItemCount === null
      ? {}
      : { deliveredItemCount, omittedItemCount: 2 - deliveredItemCount }),
  };
  const accepted = [
    Story.succeed(Provider.startTurn),
    Story.emit(Provider.turnRunning(thread)),
    Story.emit(Provider.turnCompleted(thread)),
  ];
  return story(
    Story.runningTurn(thread, question),
    Story.emit(Provider.assistantMessage(thread, answer)),
    Story.emit(Provider.turnCompleted(thread)),
    Story.emit(Provider.streamEnded(thread)),
    Story.advance("8 days"),
    Story.when(Thread.send(thread, prompt)),
    Story.call(Provider.resumeThread, {
      threadId: thread,
      nativeThreadId: previousNativeThreadId,
    }),
    fallback,
    Story.call(Provider.startTurn, { threadId: thread, text }),
    status === "pending"
      ? []
      : status === "failed"
        ? Story.fail(
            Provider.startTurn,
            Provider.startError("refused", { refusedBeforePrompt: true }),
          )
        : accepted,
    Story.projection(thread, (projection) => {
      const wire = projectThreadProjectionForWire(projection);
      const [handoff] = wire.contextHandoffs;
      assert.isDefined(handoff);
      assert.equal(wire.providerThreads[0]?.nativeThreadRef?.nativeId, nativeThreadId);
      const row = wire.turnItems.find((item) => item.type === "handoff");
      assert.isDefined(row);
      assert.equal(row.contextHandoffId, handoff.id);
      assert.isUndefined(row.summary);
      assert.isUndefined(handoff.history);
      assert.isEmpty(handoff.summaryText);
      assert.isEmpty(handoff.delivery?.itemIds ?? []);
      assert.isUndefined(handoff.delivery?.omittedItemIds);
      if (deliveredItemCount === null) {
        expect.soft(row.status).toEqual(status === "pending" ? "running" : "failed");
        if (status !== "failed") expect.soft(row.completedAt).toBeNull();
        expect(handoff).not.toHaveProperty("recovery.deliveredItemCount");
        expect(handoff).not.toHaveProperty("recovery.omittedItemCount");
      } else {
        assert.equal(row.status, "completed");
        assert.equal(handoff.delivery?.status, status);
        const stored = projection.contextHandoffs[0];
        const delivery = stored?.delivery;
        assert.lengthOf(delivery?.itemIds ?? [], deliveredItemCount);
        assert.lengthOf(
          [...(stored?.history?.omittedItemIds ?? []), ...(delivery?.omittedItemIds ?? [])],
          2 - deliveredItemCount,
        );
      }
      expect.soft(handoff).toMatchObject({ recovery });
    }),
    Story.events(thread, (events) => {
      const event = events.findLast((item) => item.type === "context-handoff.updated");
      assert.isDefined(event);
      expect.soft(projectDomainEventForWire(event)).toMatchObject({ payload: { recovery } });
    }),
    status === "pending" ? accepted : [],
    Story.runs(thread, ["completed", status === "failed" ? "failed" : "completed"]),
  );
});

it.effect("recovery with overlapping switch and 300 commands", () => {
  const commands = 300;
  const codex = { instanceId: ProviderInstanceId.make("codex"), model: "codex-model" };
  const claude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-model" };
  const story = Story.make({
    defaultModel: codex,
    providers: {
      codex: { scriptResumeThread: true, nativeThreadId: replacement },
      claude: { driver: "claudeAgent" },
    },
  });
  return story(
    Story.runningTurn(thread, "Q_ONE"),
    Story.emit(Provider.assistantMessage(thread, "A_ONE")),
    Story.emit(Provider.turnCompleted(thread)),
    Story.when(Thread.switchProvider(thread, claude)),
    Story.when(Thread.send(thread, "Q_TWO")),
    Story.call(Provider.unloadThread),
    Story.succeed(Provider.unloadThread),
    Story.turnStarts(thread, /Q_ONE.*A_ONE.*Q_TWO/s),
    ...Array.from({ length: commands }, (_, index) =>
      Story.emit(
        Provider.commandItem(thread, {
          id: `command-${index}`,
          command: `step ${index}`,
          status: "completed",
        }),
      ),
    ),
    Story.emit(Provider.assistantMessage(thread, "A_TWO")),
    Story.emit(Provider.turnCompleted(thread)),
    Story.when(Thread.switchProvider(thread, codex)),
    Story.when(Thread.send(thread, "NEXT")),
    Story.call(Provider.unloadThread),
    Story.succeed(Provider.unloadThread),
    Story.call(Provider.resumeThread, { nativeThreadId: previousNativeThreadId }),
    resumeFailure(new Error("configuration")),
    Story.turnStarts(thread, /Q_ONE.*A_ONE.*Q_TWO.*A_TWO.*NEXT/s),
    Story.emit(Provider.turnCompleted(thread)),
    Story.projection(thread, (projection) => {
      const runId = projection.runs.at(-1)?.id;
      const handoffs = projection.contextHandoffs.filter((h) => h.targetRunId === runId);
      assert.lengthOf(handoffs, 2);
      const delivered = handoffs.flatMap((handoff) => handoff.delivery?.itemIds ?? []);
      const deliveredItemCount = new Set(delivered).size;
      assert.isAtLeast(deliveredItemCount, 4);
      const wire = projectThreadProjectionForWire(projection);
      const recovery = wire.contextHandoffs.find(
        (h) => h.targetRunId === runId && h.recovery,
      )?.recovery;
      expect(recovery).toMatchObject({
        deliveredItemCount,
        omittedItemCount: commands + 4 - deliveredItemCount,
      });
    }),
  );
});

it.effect("deferred recovery across native sessions", () => {
  let index = 0;
  const story = Story.make({
    providers: {
      codex: {
        scriptResumeThread: true,
        offerPromptBeforeSuspend: true,
        nativeThreadId: ({ forceNewNativeThread }) =>
          forceNewNativeThread ? `replacement-${++index}` : undefined,
      },
    },
  });
  const check = (status: "pending" | "inline") =>
    Story.projection(thread, (projection) => {
      const wire = projectThreadProjectionForWire(projection);
      const [first, second] = wire.contextHandoffs.filter((handoff) => handoff.recovery);
      assert.isDefined(first);
      assert.isDefined(second);
      assert.isUndefined(first.delivery);
      assert.equal(first.recovery?.status, "deferred");
      assert.equal(first.recovery?.nativeThreadId, "replacement-1");
      assert.notProperty(first.recovery, "deliveredItemCount");
      const rows = wire.turnItems.filter((item) => item.type === "handoff");
      assert.equal(rows.find((row) => row.contextHandoffId === first.id)?.status, "waiting");
      assert.equal(
        rows.find((row) => row.contextHandoffId === second.id)?.status,
        status === "pending" ? "running" : "completed",
      );
      assert.equal(second.delivery?.nativeThreadId, "replacement-2");
      assert.equal(second.recovery?.status, status);
      if (status === "inline") {
        expect(second.recovery).toMatchObject({ deliveredItemCount: 3, omittedItemCount: 0 });
      }
    });
  return story(
    Story.runningTurn(thread, "OLD_Q"),
    Story.emit(Provider.assistantMessage(thread, "OLD_A")),
    Story.emit(Provider.turnCompleted(thread)),
    Story.emit(Provider.streamEnded(thread)),
    Story.advance("8 days"),
    Story.when(Thread.send(thread, "/next")),
    Story.call(Provider.resumeThread, { nativeThreadId: previousNativeThreadId }),
    resumeFailure(new Error("configuration")),
    Story.turnStarts(thread, "/next"),
    Story.emit(Provider.turnCompleted(thread)),
    Story.emit(Provider.streamEnded(thread)),
    Story.advance("8 days"),
    Story.when(Thread.send(thread, "RETRY")),
    Story.call(Provider.resumeThread, { nativeThreadId: "replacement-1" }),
    resumeFailure(new Error("configuration")),
    Story.call(Provider.startTurn, { threadId: thread, text: /OLD_Q.*OLD_A.*RETRY/s }),
    check("pending"),
    Story.succeed(Provider.startTurn),
    Story.emit(Provider.turnRunning(thread)),
    Story.emit(Provider.turnCompleted(thread)),
    check("inline"),
    Story.when(Thread.send(thread, "LAST")),
    Story.turnStarts(thread, "LAST"),
    Story.emit(Provider.turnCompleted(thread)),
  );
});

it.effect(
  "keeps the native session intact when resumeThread fails without an available model list",
  () => {
    const story = Story.make({
      providers: {
        codex: {
          scriptResumeThread: true,
          nativeThreadId: replacement,
        },
      },
    });
    const catalogError = Object.assign(
      new Error(
        'The agent started without an available model list, so it could not select "gemini-4-neon". Check the provider connection and retry.',
      ),
      { _tag: "AcpModelCatalogUnavailableError" },
    );
    return story(
      Story.runningTurn(thread, "FIRST"),
      Story.emit(Provider.assistantMessage(thread, "REPLY")),
      Story.emit(Provider.turnCompleted(thread)),
      Story.emit(Provider.streamEnded(thread)),
      Story.advance("8 days"),
      Story.when(Thread.send(thread, "RETRY_AFTER_OUTAGE")),
      Story.call(Provider.resumeThread, { nativeThreadId: previousNativeThreadId }),
      resumeFailure(catalogError),
      Story.advance("5 seconds"),
      Story.call(Provider.resumeThread, { nativeThreadId: previousNativeThreadId }),
      Story.succeed(Provider.resumeThread),
      Story.turnStarts(thread, "RETRY_AFTER_OUTAGE"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "completed"]),
      Story.projection(thread, (projection) => {
        assert.isEmpty(projection.contextHandoffs);
        assert.equal(
          projection.providerThreads[0]?.nativeThreadRef?.nativeId,
          previousNativeThreadId,
        );
      }),
    );
  },
);
