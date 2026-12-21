import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { makeAcpGracefulShutdownController } from "./acpGracefulShutdown.ts";

describe("makeAcpGracefulShutdownController", () => {
  it.effect("omits gracefulShutdown when timeout is undefined", () =>
    Effect.gen(function* () {
      const controller = yield* makeAcpGracefulShutdownController;
      const result = controller.makeGracefulShutdown({
        timeout: undefined,
        stoppingRef: yield* Ref.make(false),
        terminationErrorRef: yield* Ref.make<Option.Option<string>>(Option.none()),
        inFlightPromptsRef: yield* Ref.make<ReadonlySet<string>>(new Set()),
        startStateRef: yield* Ref.make<{ readonly _tag: string }>({ _tag: "Started" }),
        endOutgoingIfIdle: Effect.succeed(true),
        child: { exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)) },
      });
      expect("gracefulShutdown" in result).toBe(false);
    }),
  );

  it.effect(
    "skips endOutgoingIfIdle when stopping, terminated, active prompt, or not started",
    () =>
      Effect.gen(function* () {
        let endCalls = 0;
        const endOutgoingIfIdle = Effect.sync(() => {
          endCalls += 1;
          return true;
        });
        const cases = [
          {
            stopping: true,
            term: Option.none<string>(),
            prompts: new Set<string>(),
            tag: "Started",
          },
          {
            stopping: false,
            term: Option.some("err"),
            prompts: new Set<string>(),
            tag: "Started",
          },
          {
            stopping: false,
            term: Option.none<string>(),
            prompts: new Set<string>(["p1"]),
            tag: "Started",
          },
          {
            stopping: false,
            term: Option.none<string>(),
            prompts: new Set<string>(),
            tag: "NotStarted",
          },
        ] as const;

        for (const c of cases) {
          const controller = yield* makeAcpGracefulShutdownController;
          const result = controller.makeGracefulShutdown({
            timeout: "1 second",
            stoppingRef: yield* Ref.make<boolean>(c.stopping),
            terminationErrorRef: yield* Ref.make(c.term),
            inFlightPromptsRef: yield* Ref.make<ReadonlySet<string>>(c.prompts),
            startStateRef: yield* Ref.make<{ readonly _tag: string }>({ _tag: c.tag }),
            endOutgoingIfIdle,
            child: { exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)) },
            useWallClock: false,
          });
          expect("gracefulShutdown" in result).toBe(true);
          if ("gracefulShutdown" in result) {
            yield* result.gracefulShutdown;
          }
        }
        expect(endCalls).toBe(0);
      }),
  );

  it.effect(
    "suppresses runUnlessInProgress while gracefulShutdown awaits child exit and resets after",
    () =>
      Effect.gen(function* () {
        const controller = yield* makeAcpGracefulShutdownController;
        const stoppingRef = yield* Ref.make(false);
        const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const exitWaitStarted = yield* Deferred.make<void>();
        let guardedRuns = 0;

        const result = controller.makeGracefulShutdown({
          timeout: "5 seconds",
          stoppingRef,
          terminationErrorRef: yield* Ref.make<Option.Option<string>>(Option.none()),
          inFlightPromptsRef: yield* Ref.make<ReadonlySet<string>>(new Set()),
          startStateRef: yield* Ref.make<{ readonly _tag: string }>({ _tag: "Started" }),
          endOutgoingIfIdle: Effect.succeed(true),
          child: {
            exitCode: Deferred.succeed(exitWaitStarted, undefined).pipe(
              Effect.andThen(Deferred.await(exitDeferred)),
            ),
          },
          useWallClock: false,
        });
        if (!("gracefulShutdown" in result)) {
          throw new Error("Expected gracefulShutdown to be present");
        }

        yield* controller.runUnlessInProgress(
          Effect.sync(() => {
            guardedRuns += 1;
          }),
        );
        expect(guardedRuns).toBe(1);

        const fiber = yield* Effect.forkChild(result.gracefulShutdown);
        yield* Deferred.await(exitWaitStarted);
        expect(yield* Ref.get(stoppingRef)).toBe(true);

        // While gracefulShutdown is awaiting exit, onTermination scope close is suppressed.
        yield* controller.runUnlessInProgress(
          Effect.sync(() => {
            guardedRuns += 1;
          }),
        );
        expect(guardedRuns).toBe(1);

        yield* Deferred.succeed(exitDeferred, ChildProcessSpawner.ExitCode(0));
        yield* Fiber.join(fiber);

        // After gracefulShutdown finishes, in-progress flag resets.
        yield* controller.runUnlessInProgress(
          Effect.sync(() => {
            guardedRuns += 1;
          }),
        );
        expect(guardedRuns).toBe(2);
      }),
  );

  it.effect(
    "does not set stoppingRef when endOutgoingIfIdle returns false and times out cleanly",
    () =>
      Effect.gen(function* () {
        const controller = yield* makeAcpGracefulShutdownController;
        const stoppingRef = yield* Ref.make(false);
        const busyResult = controller.makeGracefulShutdown({
          timeout: "50 millis",
          stoppingRef,
          terminationErrorRef: yield* Ref.make<Option.Option<string>>(Option.none()),
          inFlightPromptsRef: yield* Ref.make<ReadonlySet<string>>(new Set()),
          startStateRef: yield* Ref.make<{ readonly _tag: string }>({ _tag: "Started" }),
          endOutgoingIfIdle: Effect.succeed(false),
          child: { exitCode: Effect.never },
          useWallClock: false,
        });
        if ("gracefulShutdown" in busyResult) {
          yield* busyResult.gracefulShutdown;
        }
        expect(yield* Ref.get(stoppingRef)).toBe(false);

        const timeoutResult = controller.makeGracefulShutdown({
          timeout: "50 millis",
          stoppingRef,
          terminationErrorRef: yield* Ref.make<Option.Option<string>>(Option.none()),
          inFlightPromptsRef: yield* Ref.make<ReadonlySet<string>>(new Set()),
          startStateRef: yield* Ref.make<{ readonly _tag: string }>({ _tag: "Started" }),
          endOutgoingIfIdle: Effect.succeed(true),
          child: { exitCode: Effect.never },
          useWallClock: false,
        });
        if (!("gracefulShutdown" in timeoutResult)) {
          throw new Error("Expected gracefulShutdown to be present");
        }
        const fiber = yield* Effect.forkChild(timeoutResult.gracefulShutdown);
        yield* TestClock.adjust("50 millis");
        yield* Fiber.join(fiber);
        expect(yield* Ref.get(stoppingRef)).toBe(true);
      }),
  );
});
