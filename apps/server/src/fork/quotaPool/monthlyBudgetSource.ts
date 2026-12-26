import {
  type GetQuotaForecastBudgetsInput,
  type GetQuotaForecastBudgetsResult,
  QuotaForecastBudgetSnapshot,
} from "@t3tools/contracts/fork/quotaForecast";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../../processRunner.ts";

const QUOTA_FORECAST_BUDGET_COMMAND_ENV = "T3CODE_QUOTA_FORECAST_BUDGET_COMMAND";

const CACHE_TTL_MS = 5 * 60_000;

type Budgets = ReadonlyArray<QuotaForecastBudgetSnapshot>;

const ISO_TIMESTAMP_WITH_OFFSET_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

function parseIsoTimestampMs(value: string): number {
  if (!ISO_TIMESTAMP_WITH_OFFSET_RE.test(value)) return Number.NaN;
  // Date.parse rolls impossible days into the next month. Check the day before applying the offset.
  const day = value.slice(0, 10);
  const validDay = Option.exists(
    DateTime.make(day),
    (date) => DateTime.formatIsoDateUtc(date) === day,
  );
  return validDay ? Date.parse(value) : Number.NaN;
}

const hasValidDates = Schema.makeFilter(
  (
    budget: Pick<
      QuotaForecastBudgetSnapshot,
      "periodStartAt" | "periodEndAt" | "forecastEndAt" | "checkedAt" | "refills"
    >,
  ) => {
    const startMs = parseIsoTimestampMs(budget.periodStartAt);
    const endMs = parseIsoTimestampMs(budget.periodEndAt);
    const forecastEndMs =
      budget.forecastEndAt === undefined ? endMs : parseIsoTimestampMs(budget.forecastEndAt);
    return (
      startMs < endMs &&
      endMs <= forecastEndMs &&
      Number.isFinite(parseIsoTimestampMs(budget.checkedAt)) &&
      (budget.refills ?? []).every((refill) => Number.isFinite(parseIsoTimestampMs(refill.at)))
    );
  },
  {
    expected:
      "valid ISO timestamps with time zones, and a billing period that ends after it starts and by the forecast end",
  },
);

const BudgetCommandOutput = Schema.Union([
  Schema.Struct({
    version: Schema.Literal(1),
    budgets: Schema.Array(QuotaForecastBudgetSnapshot.check(hasValidDates)),
  }),
  Schema.Struct({ version: Schema.Literal(1), ...QuotaForecastBudgetSnapshot.fields }).check(
    hasValidDates,
  ),
]);
const decodeBudgetCommandOutput = Schema.decodeUnknownEffect(
  Schema.fromJsonString(BudgetCommandOutput),
);

function unreadBudget(now: DateTime.Utc, error: string): QuotaForecastBudgetSnapshot {
  const monthStart = DateTime.startOf(now, "month");
  return {
    id: "monthly-budget",
    label: "Budget",
    currency: "USD",
    periodStartAt: DateTime.formatIso(monthStart),
    periodEndAt: DateTime.formatIso(DateTime.add(monthStart, { months: 1 })),
    checkedAt: DateTime.formatIso(now),
    accounts: [],
    points: [],
    error,
  };
}

export const makeMonthlyBudgetSource = Effect.gen(function* () {
  const command = (yield* HostProcess.Environment)[QUOTA_FORECAST_BUDGET_COMMAND_ENV]?.trim();
  const runner = yield* ProcessRunner.ProcessRunner;
  const lastRead = yield* Ref.make<{
    readonly succeededAtMs: number;
    readonly budgets: Budgets;
    readonly failure?: { readonly at: DateTime.Utc; readonly error: string };
  }>({
    succeededAtMs: Number.NEGATIVE_INFINITY,
    budgets: [],
  });
  const lock = yield* Semaphore.make(1);

  /** Fails with a message for the user; command output can hold secrets, so it never appears. */
  const runCommand = Effect.fn("MonthlyBudgetSource.runCommand")(function* (
    command: string,
  ): Effect.fn.Return<Budgets, string> {
    const result = yield* runner
      .run({
        command,
        args: [],
        timeout: "20 seconds",
        maxOutputBytes: 2 * 1024 * 1024,
        outputMode: "error",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.mapError(() => "Could not run the configured monthly budget command."));
    if (result.timedOut) {
      return yield* Effect.fail("The monthly budget command timed out after 20 seconds.");
    }
    if (result.code !== 0) {
      return yield* Effect.fail(
        `The monthly budget command exited with code ${result.code ?? "unknown"}.`,
      );
    }
    const output = yield* decodeBudgetCommandOutput(result.stdout).pipe(
      Effect.mapError(() => "The monthly budget command returned unexpected JSON."),
    );
    return "budgets" in output ? output.budgets : [output];
  });

  const getBudgets = Effect.fn("MonthlyBudgetSource.getBudgets")(function* (
    input: GetQuotaForecastBudgetsInput,
  ): Effect.fn.Return<GetQuotaForecastBudgetsResult> {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (!command) return { now: nowMs / 1000, budgets: [] };
    const read = Effect.gen(function* () {
      let last = yield* Ref.get(lastRead);
      if (input.force || nowMs - last.succeededAtMs >= CACHE_TTL_MS) {
        last = yield* runCommand(command).pipe(
          Effect.match({
            onSuccess: (budgets) => ({ succeededAtMs: nowMs, budgets }),
            onFailure: (error) => ({ ...last, failure: { at: now, error } }),
          }),
        );
        yield* Ref.set(lastRead, last);
      }
      const { budgets, failure } = last;
      if (!failure) return budgets;
      return budgets.length === 0
        ? [unreadBudget(failure.at, failure.error)]
        : budgets.map((budget) => ({ ...budget, error: failure.error }));
    });
    return { now: nowMs / 1000, budgets: yield* lock.withPermit(read) };
  });

  return { getBudgets };
});
