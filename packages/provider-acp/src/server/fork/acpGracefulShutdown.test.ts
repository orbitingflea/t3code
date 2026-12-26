import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { makeAcpGracefulShutdownController } from "./acpGracefulShutdown.ts";

const makeShutdown = (
  controller: Effect.Success<typeof makeAcpGracefulShutdownController>,
  overrides?: {
    readonly timeout?: Duration.Input | undefined;
    readonly stoppingRef?: Ref.Ref<boolean>;
    readonly terminationError?: Option.Option<string>;
    readonly inFlightPrompts?: ReadonlySet<string>;
    readonly startTag?: string;
    readonly endOutgoingIfIdle?: Effect.Effect<boolean>;
    readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  },
) =>
  Effect.gen(function* () {
    const result = controller.makeGracefulShutdown({
      timeout: overrides?.timeout ?? "1 second",
      stoppingRef: overrides?.stoppingRef ?? (yield* Ref.make(false)),
      terminationErrorRef: yield* Ref.make<Option.Option<string>>(
        overrides?.terminationError ?? Option.none(),
      ),
      inFlightPromptsRef: yield* Ref.make<ReadonlySet<string>>(
        overrides?.inFlightPrompts ?? new Set(),
      ),
      startStateRef: yield* Ref.make<{ readonly _tag: string }>({
        _tag: overrides?.startTag ?? "Started",
      }),
      endOutgoingIfIdle: overrides?.endOutgoingIfIdle ?? Effect.succeed(true),
      child: {
        exitCode: overrides?.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0)),
      },
      useWallClock: false,
    });
    if (!("gracefulShutdown" in result)) {
      throw new Error("Expected gracefulShutdown to be present");
    }
    return result.gracefulShutdown;
  });

describe("makeAcpGracefulShutdownController", () => {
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
          { stopping: false, term: Option.some("err"), prompts: new Set<string>(), tag: "Started" },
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
          const shutdown = yield* makeShutdown(controller, {
            stoppingRef: yield* Ref.make<boolean>(c.stopping),
            terminationError: c.term,
            inFlightPrompts: c.prompts,
            startTag: c.tag,
            endOutgoingIfIdle,
          });
          yield* shutdown;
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

        const shutdown = yield* makeShutdown(controller, {
          timeout: "5 seconds",
          stoppingRef,
          exitCode: Deferred.succeed(exitWaitStarted, undefined).pipe(
            Effect.andThen(Deferred.await(exitDeferred)),
          ),
        });

        yield* controller.runUnlessInProgress(
          Effect.sync(() => {
            guardedRuns += 1;
          }),
        );
        expect(guardedRuns).toBe(1);

        const fiber = yield* Effect.forkChild(shutdown);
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
        const busyShutdown = yield* makeShutdown(controller, {
          timeout: "50 millis",
          stoppingRef,
          endOutgoingIfIdle: Effect.succeed(false),
          exitCode: Effect.never,
        });
        yield* busyShutdown;
        expect(yield* Ref.get(stoppingRef)).toBe(false);

        const timeoutShutdown = yield* makeShutdown(controller, {
          timeout: "50 millis",
          stoppingRef,
          exitCode: Effect.never,
        });
        const fiber = yield* Effect.forkChild(timeoutShutdown);
        yield* TestClock.adjust("50 millis");
        yield* Fiber.join(fiber);
        expect(yield* Ref.get(stoppingRef)).toBe(true);
      }),
  );
});
