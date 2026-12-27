import type { MessageId, ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDeliveredProviderTurn,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { type EarlierRun, unsentRuns } from "@t3tools/voice-delivery";

interface UnsentRunsInput extends Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "attempts" | "providerTurns"
> {
  readonly threadId: ThreadId;
  readonly run: {
    readonly ordinal: number;
    readonly providerThreadId: ProviderThreadId | null;
  };
  /** The handoffs that the run delivers. */
  readonly handoffs: ReadonlyArray<
    Pick<
      OrchestrationV2ContextHandoff,
      "threadId" | "toProviderThreadId" | "fromProviderThreadIds" | "coveredRunOrdinals"
    >
  >;
  readonly isSlashCommand: (messageId: MessageId) => boolean;
}

/** The earlier runs whose messages this run sends again. */
export function findUnsentRuns(input: UnsentRunsInput): {
  /** Missed by the run's own provider thread. */
  readonly session: ReadonlySet<RunId>;
  /** Left unanswered by the provider threads that a handoff comes from. */
  readonly handoff: ReadonlySet<RunId>;
} {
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
  const earlier = input.runs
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
  const ids = (runs: ReadonlyArray<(typeof earlier)[number]>) => runs.map(({ run }) => run.id);
  return {
    session: new Set(ids(unsentRuns(earlier, "session"))),
    handoff: new Set(
      input.handoffs.flatMap((handoff) => {
        // Merge-back ranges number another thread's runs.
        if (
          handoff.threadId !== input.threadId ||
          handoff.toProviderThreadId !== providerThreadId
        ) {
          return [];
        }
        const { from, to } = handoff.coveredRunOrdinals;
        const covers = ({ run, here }: (typeof earlier)[number]) =>
          run.ordinal >= from &&
          run.ordinal <= to &&
          run.providerThreadId !== null &&
          (here || handoff.fromProviderThreadIds.includes(run.providerThreadId));
        return ids(
          unsentRuns(
            earlier.map((source) => ({ ...source, covered: covers(source) })),
            "handoff",
          ),
        );
      }),
    ),
  };
}
