import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../../processRunner.ts";
import { makeMonthlyBudgetSource } from "./monthlyBudgetSource.ts";

const ok = (stdout: string) => ({ stdout, stderr: "", code: 0, timedOut: false });
const fail = (code: number) => ({ stdout: "", stderr: "", code, timedOut: false });
const refill = (at: string) => [{ at, amount: 50, accountId: "acct-1", accountLabel: "Primary" }];
const payload = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: 1,
    id: "gcp",
    label: "GCP",
    currency: "USD",
    periodStartAt: "2026-12-01T08:00:00Z",
    periodEndAt: "2027-01-01T08:00:00Z",
    checkedAt: "2026-12-15T12:00:00Z",
    accounts: [{ id: "acct-1", label: "Primary", active: true, spent: 20, cap: 100 }],
    points: [],
    ...overrides,
  });

function makeSource(outputs: ReadonlyArray<ReturnType<typeof ok>>) {
  let calls = 0;
  const run = () => Effect.succeed(outputs[calls++]!);
  const runner = { run } as unknown as ProcessRunner.ProcessRunner["Service"];
  return makeMonthlyBudgetSource.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Environment, { T3CODE_QUOTA_FORECAST_BUDGET_COMMAND: "budget" }),
        Layer.succeed(ProcessRunner.ProcessRunner, runner),
      ),
    ),
    Effect.map((source) => ({ source, callCount: () => calls })),
  );
}

describe("monthlyBudgetSource", () => {
  it.effect("rebuilds error placeholders on each failure and preserves cached budgets", () =>
    Effect.gen(function* () {
      const empty = ok(JSON.stringify({ version: 1, budgets: [] }));
      const { source } = yield* makeSource([fail(1), fail(2), empty, fail(3), fail(4)]);
      const readAt = (iso: string, force = false) =>
        TestClock.setTime(Date.parse(iso)).pipe(
          Effect.andThen(source.getBudgets(force ? { force: true } : {})),
          Effect.map((r) => r.budgets),
        );
      const b1 = (yield* readAt("2026-12-20T10:00:00.000Z"))[0]!;
      expect(b1.checkedAt).toBe("2026-12-20T10:00:00.000Z");
      expect(b1.periodStartAt).toBe("2026-12-01T00:00:00.000Z");
      expect(b1.periodEndAt).toBe("2027-01-01T00:00:00.000Z");
      expect(b1.error).toContain("code 1");
      const b2 = (yield* readAt("2027-01-05T14:30:00.000Z"))[0]!;
      expect(b2.checkedAt).toBe("2027-01-05T14:30:00.000Z");
      expect(b2.periodStartAt).toBe("2027-01-01T00:00:00.000Z");
      expect(yield* readAt("2027-01-05T14:30:00.000Z", true)).toEqual([]);
      expect((yield* readAt("2027-01-05T14:40:00.000Z"))[0]?.checkedAt).toBe(
        "2027-01-05T14:40:00.000Z",
      );
      const b4 = (yield* readAt("2027-02-02T09:00:00.000Z"))[0]!;
      expect(b4.checkedAt).toBe("2027-02-02T09:00:00.000Z");
      expect(b4.periodStartAt).toBe("2027-02-01T00:00:00.000Z");
      const cached = yield* makeSource([ok(payload()), fail(1)]);
      yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
      const first = (yield* cached.source.getBudgets({})).budgets[0]!;
      expect([first.error, "version" in first]).toEqual([undefined, false]);
      yield* TestClock.setTime(Date.parse("2026-12-15T12:02:00.000Z"));
      expect((yield* cached.source.getBudgets({})).budgets[0]?.error).toBeUndefined();
      expect(cached.callCount()).toBe(1);
      expect((yield* cached.source.getBudgets({ force: true })).budgets[0]?.error).toContain("1");
      expect((yield* cached.source.getBudgets({})).budgets[0]?.error).toBeUndefined();
    }),
  );

  it.effect("rejects impossible calendar dates and timezone-less timestamps", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
      for (const patch of [
        { forecastEndAt: "2027-02-30T00:00:00Z" },
        { periodEndAt: "2027-02-29T00:00:00Z" },
        { checkedAt: "2026-12-15T12:00:00" },
        { refills: refill("2026-12-20T00:00:00") },
        { refills: refill("2027-02-30T00:00:00Z") },
      ]) {
        const { source } = yield* makeSource([ok(payload(patch))]);
        expect((yield* source.getBudgets({})).budgets[0]?.error).toContain("unexpected JSON");
      }
      const leap = payload({
        periodStartAt: "2024-02-01T00:00:00-08:00",
        periodEndAt: "2024-02-29T23:59:59.500-08:00",
        checkedAt: "2024-02-15T12:00:00Z",
        refills: refill("2024-02-29T08:00:00+02:00"),
      });
      const { source } = yield* makeSource([ok(leap)]);
      expect((yield* source.getBudgets({})).budgets[0]?.error).toBeUndefined();
    }),
  );

  it.effect("serves stale budgets immediately while refreshing once in the background", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      let calls = 0;
      const runner = {
        run: () =>
          Effect.gen(function* () {
            calls += 1;
            if (calls === 1) return ok(payload({ label: "Initial" }));
            yield* Deferred.await(gate);
            return ok(payload({ label: "Refreshed" }));
          }),
      } as unknown as ProcessRunner.ProcessRunner["Service"];
      const source = yield* makeMonthlyBudgetSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Environment, {
              T3CODE_QUOTA_FORECAST_BUDGET_COMMAND: "budget",
            }),
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
          ),
        ),
      );
      yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
      expect((yield* source.getBudgets({})).budgets[0]?.label).toBe("Initial");
      expect(calls).toBe(1);

      yield* TestClock.setTime(Date.parse("2026-12-15T12:06:00.000Z"));
      const stale1 = yield* source.getBudgets({});
      const stale2 = yield* source.getBudgets({});
      expect(stale1.budgets[0]?.label).toBe("Initial");
      expect(stale2.budgets[0]?.label).toBe("Initial");

      yield* Deferred.succeed(gate, undefined);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(calls).toBe(2);
      expect((yield* source.getBudgets({})).budgets[0]?.label).toBe("Refreshed");
    }).pipe(Effect.scoped),
  );

  it.effect("surfaces background refresh errors on subsequent stale reads until recovery", () =>
    Effect.gen(function* () {
      const { source } = yield* makeSource([
        ok(payload({ label: "Initial" })),
        fail(2),
        ok(payload({ label: "Recovered" })),
      ]);
      yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
      expect((yield* source.getBudgets({})).budgets[0]?.error).toBeUndefined();

      yield* TestClock.setTime(Date.parse("2026-12-15T12:06:00.000Z"));
      expect((yield* source.getBudgets({})).budgets[0]?.label).toBe("Initial");
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const afterBgFail = (yield* source.getBudgets({})).budgets[0]!;
      expect(afterBgFail.label).toBe("Initial");
      expect(afterBgFail.error).toContain("code 2");

      yield* TestClock.setTime(Date.parse("2026-12-15T12:08:00.000Z"));
      yield* source.getBudgets({});
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const recovered = (yield* source.getBudgets({})).budgets[0]!;
      expect(recovered.label).toBe("Recovered");
      expect(recovered.error).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect("drops cached budgets past the 24-hour stale limit when refresh fails", () =>
    Effect.gen(function* () {
      const { source } = yield* makeSource([ok(payload({ label: "December" })), fail(2), fail(3)]);
      yield* TestClock.setTime(Date.parse("2026-12-15T12:00:00.000Z"));
      expect((yield* source.getBudgets({})).budgets[0]?.label).toBe("December");

      yield* TestClock.setTime(Date.parse("2026-12-16T12:00:00.000Z"));
      const expired = (yield* source.getBudgets({})).budgets[0]!;
      expect(expired.id).toBe("monthly-budget");
      expect(expired.accounts).toEqual([]);
      expect(expired.error).toContain("code 2");

      yield* TestClock.setTime(Date.parse("2026-12-16T12:05:00.000Z"));
      const expiredForced = (yield* source.getBudgets({ force: true })).budgets[0]!;
      expect(expiredForced.id).toBe("monthly-budget");
      expect(expiredForced.accounts).toEqual([]);
      expect(expiredForced.error).toContain("code 3");
    }).pipe(Effect.scoped),
  );
});
