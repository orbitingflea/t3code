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

export const QUOTA_FORECAST_BUDGET_COMMAND_ENV = "T3CODE_QUOTA_FORECAST_BUDGET_COMMAND";

const CACHE_TTL_MS = 5 * 60_000;
const COMMAND_TIMEOUT = "20 seconds";
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

const SingleBudgetPayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  ...QuotaForecastBudgetSnapshot.fields,
});

const MultiBudgetPayloadSchema = Schema.Struct({
  version: Schema.Literal(1),
  budgets: Schema.Array(QuotaForecastBudgetSnapshot),
});

const BudgetCommandPayloadSchema = Schema.Union([
  MultiBudgetPayloadSchema,
  SingleBudgetPayloadSchema,
]);

const decodeBudgetCommandJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(BudgetCommandPayloadSchema),
);

interface CachedBudgets {
  readonly fetchedAtMs: number;
  readonly budgets: ReadonlyArray<QuotaForecastBudgetSnapshot>;
}

function fallbackMonthBounds(nowMs: number): {
  readonly periodStartAt: string;
  readonly periodEndAt: string;
  readonly checkedAt: string;
} {
  const now = DateTime.makeUnsafe(nowMs);
  const parts = DateTime.toPartsUtc(now);
  const start = DateTime.makeUnsafe({ year: parts.year, month: parts.month, day: 1 });
  const end =
    parts.month === 12
      ? DateTime.makeUnsafe({ year: parts.year + 1, month: 1, day: 1 })
      : DateTime.makeUnsafe({ year: parts.year, month: parts.month + 1, day: 1 });
  return {
    periodStartAt: DateTime.formatIso(start),
    periodEndAt: DateTime.formatIso(end),
    checkedAt: DateTime.formatIso(now),
  };
}

function errorSnapshot(nowMs: number, message: string): QuotaForecastBudgetSnapshot {
  const bounds = fallbackMonthBounds(nowMs);
  return {
    id: "monthly-budget",
    label: "Budget",
    currency: "USD",
    periodStartAt: bounds.periodStartAt,
    periodEndAt: bounds.periodEndAt,
    checkedAt: bounds.checkedAt,
    accounts: [],
    points: [],
    error: message,
  };
}

function stripVersion(
  payload: typeof BudgetCommandPayloadSchema.Type,
): ReadonlyArray<QuotaForecastBudgetSnapshot> {
  if ("budgets" in payload) {
    return payload.budgets;
  }
  const { version: _version, ...snapshot } = payload;
  return [snapshot];
}

export interface MonthlyBudgetSource {
  readonly getBudgets: (
    input: GetQuotaForecastBudgetsInput,
  ) => Effect.Effect<GetQuotaForecastBudgetsResult>;
}

export const makeMonthlyBudgetSource = Effect.fn("MonthlyBudgetSource.make")(function* (options?: {
  readonly command?: string;
}) {
  const envOption = yield* Effect.serviceOption(HostProcess.Environment);
  const runnerOption = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const configuredCommand =
    options?.command?.trim() ??
    (Option.isSome(envOption)
      ? envOption.value[QUOTA_FORECAST_BUDGET_COMMAND_ENV]?.trim()
      : undefined);
  const command = configuredCommand && configuredCommand.length > 0 ? configuredCommand : undefined;
  const cacheRef = yield* Ref.make<CachedBudgets | null>(null);
  const lock = yield* Semaphore.make(1);

  const runCommand = Effect.fnUntraced(function* (nowMs: number) {
    if (command === undefined || Option.isNone(runnerOption)) {
      return [] as ReadonlyArray<QuotaForecastBudgetSnapshot>;
    }
    const runResult = yield* runnerOption.value
      .run({
        command,
        args: [],
        timeout: COMMAND_TIMEOUT,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        outputMode: "error",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.result);

    let failureDetail: string | undefined;
    if (runResult._tag === "Failure") {
      failureDetail = "Could not run the configured monthly budget command.";
    } else if (runResult.success.timedOut) {
      failureDetail = "The monthly budget command timed out after 20 seconds.";
    } else if (runResult.success.code !== 0) {
      failureDetail = `The monthly budget command exited with code ${String(runResult.success.code ?? "unknown")}.`;
    } else {
      const decoded = yield* decodeBudgetCommandJson(runResult.success.stdout).pipe(Effect.result);
      if (decoded._tag === "Success") {
        const budgets = stripVersion(decoded.success);
        yield* Ref.set(cacheRef, { fetchedAtMs: nowMs, budgets });
        return budgets;
      }
      failureDetail = "The monthly budget command returned unexpected JSON.";
    }

    const previous = yield* Ref.get(cacheRef);
    if (previous !== null && previous.budgets.length > 0) {
      return previous.budgets.map((budget) => ({ ...budget, error: failureDetail }));
    }
    return [errorSnapshot(nowMs, failureDetail)];
  });

  const getBudgets: MonthlyBudgetSource["getBudgets"] = Effect.fnUntraced(function* (input) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const nowSeconds = nowMs / 1000;
    if (command === undefined || Option.isNone(runnerOption)) {
      return { now: nowSeconds, budgets: [] };
    }
    const budgets = yield* lock.withPermit(
      Effect.gen(function* () {
        const cached = yield* Ref.get(cacheRef);
        if (!input.force && cached !== null && nowMs - cached.fetchedAtMs < CACHE_TTL_MS) {
          return cached.budgets;
        }
        return yield* runCommand(nowMs);
      }),
    );
    return { now: nowSeconds, budgets };
  });

  return { getBudgets } satisfies MonthlyBudgetSource;
});
