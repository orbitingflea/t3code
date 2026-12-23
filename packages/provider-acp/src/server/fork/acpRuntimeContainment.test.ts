import { assert, describe, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeAcpRuntimeContainment } from "./acpRuntimeContainment.ts";

describe("makeAcpRuntimeContainment", () => {
  it.effect("accepts Signaled child exitStatus and reaps systemd scope unit", () =>
    Effect.gen(function* () {
      const reapedUnits: Array<readonly [string, number | undefined]> = [];
      const containment = makeAcpRuntimeContainment({
        child: {
          exitStatus: Effect.succeed({
            _tag: "Signaled",
            signal: "SIGKILL",
          } as unknown as ChildProcessSpawner.ExitStatus),
        },
        scopeUnit: "t3code-acp-12345678.scope",
        agentScope: {
          ...AgentScope.defaultValue(),
          reapScope: (unit, timeoutMs) =>
            Effect.sync(() => {
              reapedUnits.push([unit, timeoutMs]);
              return { reaped: true, hadLiveProcesses: false };
            }),
        },
        useWallClock: false,
      });

      yield* containment;
      assert.deepEqual(reapedUnits, [["t3code-acp-12345678.scope", 5_000]]);
    }),
  );

  it.effect("fails when child.exitStatus times out and allows retry after exit", () =>
    Effect.gen(function* () {
      const exitDeferred = yield* Deferred.make<ChildProcessSpawner.ExitStatus>();
      let reapAttempts = 0;
      const containment = makeAcpRuntimeContainment({
        child: { exitStatus: Deferred.await(exitDeferred) },
        scopeUnit: "t3code-acp-12345678.scope",
        agentScope: {
          ...AgentScope.defaultValue(),
          reapScope: () =>
            Effect.sync(() => {
              reapAttempts += 1;
              return { reaped: reapAttempts >= 2, hadLiveProcesses: false };
            }),
        },
        exitTimeoutMs: 5_000,
        reapTimeoutMs: 5_000,
        useWallClock: false,
      });

      const firstFiber = yield* Effect.forkChild(Effect.exit(containment));
      yield* TestClock.adjust("5 seconds");
      const firstExit = yield* Fiber.join(firstFiber);
      assert.isTrue(Exit.isFailure(firstExit));
      assert.strictEqual(reapAttempts, 0);

      // Once the child exits, first reap attempt fails transiently; second retry succeeds.
      yield* Deferred.succeed(exitDeferred, {
        _tag: "Exited",
        code: 0,
      } as unknown as ChildProcessSpawner.ExitStatus);
      const secondExit = yield* Effect.exit(containment);
      assert.isTrue(Exit.isFailure(secondExit));
      assert.strictEqual(reapAttempts, 1);

      const thirdExit = yield* Effect.exit(containment);
      assert.isTrue(Exit.isSuccess(thirdExit));
      assert.strictEqual(reapAttempts, 2);
    }),
  );
});
