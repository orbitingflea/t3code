import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import {
  QUOTA_FORECAST_BUDGET_COMMAND_ENV,
  makeMonthlyBudgetSource,
} from "./monthlyBudgetSource.ts";

const SAMPLE_BUDGET = {
  version: 1,
  id: "gcp",
  label: "GCP",
  currency: "USD",
  periodLabel: "2026-12 (PT)",
  periodStartAt: "2026-12-01T08:00:00Z",
  periodEndAt: "2027-01-01T08:00:00Z",
  checkedAt: "2026-12-23T01:30:00Z",
  billingEnabled: true,
  accounts: [
    {
      id: "acct-1",
      label: "Primary Billing",
      active: false,
      spent: 36.5,
      cap: 80,
      credit: 100,
      rotateAt: 70,
    },
    {
      id: "acct-2",
      label: "Secondary Billing",
      active: true,
      spent: 31.5,
      cap: 80,
      credit: 100,
      rotateAt: 70,
    },
  ],
  points: [
    { ts: 1796112000, spent: 0 },
    { ts: 1797966000, spent: 68 },
  ],
};
const SAMPLE_PAYLOAD = JSON.stringify(SAMPLE_BUDGET);

function runnerLayer(
  handler: (command: string) => {
    readonly stdout: string;
    readonly stderr?: string;
    readonly code?: number | null;
    readonly timedOut?: boolean;
  },
) {
  return Layer.succeed(ProcessRunner.ProcessRunner, {
    run: (input) => {
      const res = handler(input.command);
      return Effect.succeed({
        stdout: res.stdout,
        stderr: res.stderr ?? "",
        code: (res.code ?? 0) as ChildProcessSpawner.ExitCode | null,
        timedOut: res.timedOut ?? false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      });
    },
  });
}

describe("monthlyBudgetSource", () => {
  it.effect("returns empty list when command env is unset", () =>
    Effect.gen(function* () {
      const source = yield* makeMonthlyBudgetSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Environment, {}),
            runnerLayer(() => ({ stdout: SAMPLE_PAYLOAD })),
          ),
        ),
      );
      const result = yield* source.getBudgets({});
      expect(result.budgets).toEqual([]);
    }),
  );

  it.effect("decodes single budget payload, caches reads, and refreshes when forced", () =>
    Effect.gen(function* () {
      let calls = 0;
      const env = Layer.mergeAll(
        Layer.succeed(HostProcess.Environment, {
          [QUOTA_FORECAST_BUDGET_COMMAND_ENV]: "/usr/local/bin/budget-export",
        }),
        runnerLayer(() => {
          calls += 1;
          return { stdout: SAMPLE_PAYLOAD };
        }),
      );
      const source = yield* makeMonthlyBudgetSource.pipe(Effect.provide(env));

      const first = yield* source.getBudgets({});
      const second = yield* source.getBudgets({});
      const forced = yield* source.getBudgets({ force: true });

      expect(calls).toBe(2);
      expect(first.budgets).toHaveLength(1);
      expect(first.budgets[0]?.id).toBe("gcp");
      expect(first.budgets[0]?.accounts).toHaveLength(2);
      expect(second.budgets).toEqual(first.budgets);
      expect(forced.budgets).toEqual(first.budgets);
    }),
  );

  it.effect("keeps last good snapshot with error note when a forced refresh fails", () =>
    Effect.gen(function* () {
      let calls = 0;
      const env = Layer.mergeAll(
        Layer.succeed(HostProcess.Environment, {
          [QUOTA_FORECAST_BUDGET_COMMAND_ENV]: "/usr/local/bin/budget-export",
        }),
        runnerLayer(() => {
          calls += 1;
          if (calls === 1) return { stdout: SAMPLE_PAYLOAD };
          return { stdout: "", stderr: "secret-token-leak: BigQuery timeout", code: 1 };
        }),
      );
      const source = yield* makeMonthlyBudgetSource.pipe(Effect.provide(env));

      const ok = yield* source.getBudgets({});
      expect(ok.budgets[0]?.error).toBeUndefined();

      const failed = yield* source.getBudgets({ force: true });
      expect(failed.budgets).toHaveLength(1);
      expect(failed.budgets[0]?.id).toBe("gcp");
      expect(failed.budgets[0]?.accounts).toHaveLength(2);
      expect(failed.budgets[0]?.error).toBe("The monthly budget command exited with code 1.");
      expect(failed.budgets[0]?.error).not.toContain("secret-token-leak");
      expect((yield* source.getBudgets({})).budgets).toEqual(failed.budgets);
    }),
  );

  it.effect.each([
    { problem: "an invalid date", period: { periodStartAt: "2026-13-40" } },
    { problem: "a reversed period", period: { periodEndAt: "2026-11-01T08:00:00Z" } },
  ])("keeps the last good snapshot when the command reports $problem", ({ period }) =>
    Effect.gen(function* () {
      let stdout = SAMPLE_PAYLOAD;
      const source = yield* makeMonthlyBudgetSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Environment, {
              [QUOTA_FORECAST_BUDGET_COMMAND_ENV]: "/usr/local/bin/budget-export",
            }),
            runnerLayer(() => ({ stdout })),
          ),
        ),
      );
      yield* source.getBudgets({});
      stdout = JSON.stringify({ ...SAMPLE_BUDGET, ...period });
      const { budgets } = yield* source.getBudgets({ force: true });
      expect(budgets[0]).toMatchObject({
        periodStartAt: "2026-12-01T08:00:00Z",
        periodEndAt: "2027-01-01T08:00:00Z",
        error: "The monthly budget command returned unexpected JSON.",
      });
    }),
  );
});
