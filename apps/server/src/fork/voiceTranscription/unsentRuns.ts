import type { MessageId, ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDeliveredProviderTurn,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { type EarlierRun, unsentRuns } from "@t3tools/voice-delivery";

interface EarlierRunsInput extends Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "attempts" | "providerTurns"
> {
  readonly threadId: ThreadId;
  readonly run: {
    readonly ordinal: number;
    readonly providerThreadId: ProviderThreadId | null;
  };
  readonly isSlashCommand: (messageId: MessageId) => boolean;
}

/** From the newest to the oldest. */
function earlierRuns(input: EarlierRunsInput) {
  const { ordinal, providerThreadId } = input.run;
  const delivered = new Set<string>();
  const dropped = new Set<string>();
  for (const turn of input.providerTurns) {
    if (turn.runAttemptId === null) continue;
    (isDeliveredProviderTurn(turn) ? delivered : dropped).add(turn.runAttemptId);
  }
  const took = new Set(
    input.attempts
      .filter(
        (attempt) => attempt.providerThreadId === providerThreadId && delivered.has(attempt.id),
      )
      .map((attempt) => attempt.runId),
  );
  const outcome = (run: OrchestrationV2Run): EarlierRun["outcome"] => {
    if (run.status === "completed") return "answered";
    if (run.status === "failed" || run.status === "interrupted") return "unanswered";
    return run.status === "cancelled" &&
      run.activeAttemptId !== null &&
      dropped.has(run.activeAttemptId)
      ? "dropped"
      : "other";
  };
  return input.runs
    .filter((run) => run.ordinal < ordinal)
    .toSorted((left, right) => right.ordinal - left.ordinal)
    .map((run) => ({
      run,
      covered: false,
      outcome: outcome(run),
      command: input.isSlashCommand(run.userMessageId),
      here: run.providerThreadId !== null && run.providerThreadId === providerThreadId,
      took: took.has(run.id),
      tookLast: run.activeAttemptId !== null && delivered.has(run.activeAttemptId),
    }));
}

const runIds = (earlier: ReturnType<typeof earlierRuns>, way: "session" | "handoff") =>
  unsentRuns(earlier, way).map(({ run }) => run.id);

/** The earlier runs whose messages this run sends again because its provider thread missed them. */
export const findMissedRuns = (input: EarlierRunsInput): ReadonlySet<RunId> =>
  new Set(runIds(earlierRuns(input), "session"));

/** The runs whose messages this one sends again because other provider threads left them unanswered. */
export function findHandedOverRuns(
  input: EarlierRunsInput & {
    /** The handoffs that the run delivers. */
    readonly handoffs: ReadonlyArray<
      Pick<
        OrchestrationV2ContextHandoff,
        "threadId" | "toProviderThreadId" | "fromProviderThreadIds" | "coveredRunOrdinals"
      >
    >;
  },
): ReadonlySet<RunId> {
  // Merge-back ranges number another thread's runs.
  const handoffs = input.handoffs.filter(
    (handoff) =>
      handoff.threadId === input.threadId &&
      handoff.toProviderThreadId === input.run.providerThreadId,
  );
  if (handoffs.length === 0) return new Set();
  const earlier = earlierRuns(input);
  return new Set(
    handoffs.flatMap(({ coveredRunOrdinals: { from, to }, fromProviderThreadIds }) =>
      runIds(
        earlier.map((source) => ({
          ...source,
          covered:
            source.run.ordinal >= from &&
            source.run.ordinal <= to &&
            source.run.providerThreadId !== null &&
            (source.here || fromProviderThreadIds.includes(source.run.providerThreadId)),
        })),
        "handoff",
      ),
    ),
  );
}
