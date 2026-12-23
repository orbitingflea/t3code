import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { reapAgentScope, type ReapScopeState } from "./reapAgentScope.ts";

describe("reapAgentScope", () => {
  it.effect("writes cgroup.kill=1 and polls every 50ms until populated=false", () =>
    Effect.gen(function* () {
      let reads = 0;
      const cgroupKills: Array<string> = [];
      const sigkills: Array<string> = [];
      const states: ReadonlyArray<ReapScopeState> = [
        {
          loadState: "loaded",
          activeState: "active",
          populated: true,
          controlGroup: "/user.slice/t3code-acp-1.scope",
        },
        {
          loadState: "loaded",
          activeState: "deactivating",
          populated: true,
          controlGroup: "/user.slice/t3code-acp-1.scope",
        },
        {
          loadState: "loaded",
          activeState: "deactivating",
          populated: false,
          controlGroup: "/user.slice/t3code-acp-1.scope",
        },
      ];

      const fiber = yield* Effect.forkChild(
        reapAgentScope(
          {
            readScope: () =>
              Effect.sync(() => {
                const state = states[Math.min(reads, states.length - 1)];
                reads += 1;
                return state;
              }),
            writeCgroupKill: (controlGroup) =>
              Effect.sync(() => {
                cgroupKills.push(controlGroup);
                return true;
              }),
            sendSigkill: (unit) =>
              Effect.sync(() => {
                sigkills.push(unit);
                return true;
              }),
            pollIntervalMs: 50,
            defaultTimeoutMs: 5_000,
          },
          "t3code-acp-1.scope",
        ),
      );

      yield* TestClock.adjust("100 millis");
      const result = yield* Fiber.join(fiber);
      assert.deepEqual(result, { reaped: true, hadLiveProcesses: true });
      assert.deepEqual(cgroupKills, ["/user.slice/t3code-acp-1.scope"]);
      assert.deepEqual(sigkills, []);
      assert.strictEqual(reads, 3);
    }),
  );

  it.effect("falls back to SIGKILL when cgroup.kill fails and returns true once gone", () =>
    Effect.gen(function* () {
      let reads = 0;
      const sigkills: Array<string> = [];
      const fiber = yield* Effect.forkChild(
        reapAgentScope(
          {
            readScope: () =>
              Effect.sync(() => {
                reads += 1;
                return reads === 1
                  ? {
                      loadState: "loaded",
                      activeState: "active",
                      populated: true,
                      controlGroup: "/user.slice/t3code-acp-2.scope",
                    }
                  : {
                      loadState: "not-found",
                      activeState: "inactive",
                      populated: undefined,
                    };
              }),
            writeCgroupKill: () => Effect.succeed(false),
            sendSigkill: (unit) =>
              Effect.sync(() => {
                sigkills.push(unit);
                return true;
              }),
          },
          "t3code-acp-2.scope",
        ),
      );

      const result = yield* Fiber.join(fiber);
      assert.deepEqual(result, { reaped: true, hadLiveProcesses: true });
      assert.deepEqual(sigkills, ["t3code-acp-2.scope"]);
    }),
  );

  it.effect("reports no live processes when scope is already gone or populated is unknown", () =>
    Effect.gen(function* () {
      const gone = yield* reapAgentScope(
        {
          readScope: () =>
            Effect.succeed({
              loadState: "not-found",
              activeState: "inactive",
              populated: undefined,
            }),
          writeCgroupKill: () => Effect.succeed(true),
          sendSigkill: () => Effect.succeed(true),
        },
        "t3code-job-gone.scope",
      );
      assert.deepEqual(gone, { reaped: true, hadLiveProcesses: false });

      let reads = 0;
      const raced = yield* reapAgentScope(
        {
          readScope: () =>
            Effect.sync(() => {
              reads += 1;
              return reads === 1
                ? {
                    loadState: "loaded",
                    activeState: "active",
                    populated: undefined,
                    controlGroup: "/user.slice/t3code-job-race.scope",
                  }
                : {
                    loadState: "not-found",
                    activeState: "inactive",
                    populated: undefined,
                  };
            }),
          writeCgroupKill: () => Effect.succeed(false),
          sendSigkill: () => Effect.succeed(true),
        },
        "t3code-job-race.scope",
      );
      assert.deepEqual(raced, { reaped: true, hadLiveProcesses: false });
    }),
  );

  it.effect(
    "returns false on timeout when scope stays populated or readScope fails transiently",
    () =>
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          reapAgentScope(
            {
              readScope: () => Effect.undefined,
              writeCgroupKill: () => Effect.succeed(false),
              sendSigkill: () => Effect.succeed(false),
              pollIntervalMs: 50,
              defaultTimeoutMs: 200,
            },
            "t3code-acp-3.scope",
          ),
        );

        yield* TestClock.adjust("250 millis");
        const result = yield* Fiber.join(fiber);
        assert.deepEqual(result, { reaped: false, hadLiveProcesses: false });
      }),
  );

  it.effect("rejects non-managed scope unit names", () =>
    Effect.gen(function* () {
      const result = yield* reapAgentScope(
        {
          readScope: () => Effect.undefined,
          writeCgroupKill: () => Effect.succeed(true),
          sendSigkill: () => Effect.succeed(true),
        },
        "user.slice",
      );
      assert.deepEqual(result, { reaped: false, hadLiveProcesses: false });
    }),
  );
});
