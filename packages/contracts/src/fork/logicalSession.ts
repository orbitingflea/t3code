import { NonNegativeInt, PositiveInt, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

export const LogicalRunnerId = Schema.NonEmptyString.pipe(Schema.brand("LogicalRunnerId"));
export type LogicalRunnerId = typeof LogicalRunnerId.Type;

export const PRIMARY_RUNNER_ID = LogicalRunnerId.make("primary");
export const FAST_VOICE_RUNNER_ID = LogicalRunnerId.make("fast");

export const LogicalRunnerRole = Schema.Literals(["primary", "fast", "worker"]);
export type LogicalRunnerRole = typeof LogicalRunnerRole.Type;

export const LogicalRunnerStatus = Schema.Literals(["active", "stopped", "retired", "removed"]);
export type LogicalRunnerStatus = typeof LogicalRunnerStatus.Type;

export const LogicalSpeakingPolicy = Schema.Literals([
  "direct",
  "prefix_speak_silent",
  "tool_only",
]);
export type LogicalSpeakingPolicy = typeof LogicalSpeakingPolicy.Type;

export const DEFAULT_SUBSCRIPTION_TURNS = 3;
export const MIN_SUBSCRIPTION_TURNS = 1;
export const MAX_SUBSCRIPTION_TURNS = 20;
export const DEFAULT_SUBSCRIPTION_IDLE_MINUTES = 25;
export const MIN_SUBSCRIPTION_IDLE_MINUTES = 1;
export const MAX_SUBSCRIPTION_IDLE_MINUTES = 120;

export const LogicalSessionRunner = Schema.Struct({
  threadId: ThreadId,
  runnerId: LogicalRunnerId,
  role: LogicalRunnerRole,
  physicalThreadId: ThreadId,
  generation: PositiveInt,
  cursorSeq: NonNegativeInt,
  acknowledgedSeq: NonNegativeInt,
  status: LogicalRunnerStatus,
  /** How the other runners address it. */
  name: Schema.String,
  /** Whether each user message in the main thread also goes to this runner. */
  receivesUserMessages: Schema.Boolean,
  /** Inclusive session user-turn count until which a temporary lease stays active. */
  subscribedUntilTurn: Schema.NullOr(NonNegativeInt),
  /** ISO wall-clock deadline until which a temporary lease stays active. */
  subscribedUntilAt: Schema.NullOr(Schema.String),
  canManageRunners: Schema.Boolean,
  /** The work it was created for, sent again when it starts over. */
  task: Schema.NullOr(Schema.String),
  /** The main thread's run it was created in; rolling that run back removes it. */
  createdInRunId: Schema.NullOr(RunId),
  /** Main-thread activity after this is caught up on; earlier activity only as recent history. */
  caughtUpFrom: Schema.String,
});
export type LogicalSessionRunner = typeof LogicalSessionRunner.Type;

/** Whether a runner is currently subscribed to direct user messages (permanent or active lease). */
export const isRunnerSubscribed = (
  runner: Pick<
    LogicalSessionRunner,
    "role" | "status" | "receivesUserMessages" | "subscribedUntilTurn" | "subscribedUntilAt"
  >,
  userTurnCount: number,
  nowMs: number,
): boolean => {
  if (runner.status === "removed") return false;
  if (runner.role === "fast" || runner.receivesUserMessages) return true;
  if (runner.subscribedUntilTurn === null && runner.subscribedUntilAt === null) return false;
  if (runner.subscribedUntilTurn !== null && userTurnCount > runner.subscribedUntilTurn) {
    return false;
  }
  if (runner.subscribedUntilAt !== null) {
    const untilMs = Date.parse(runner.subscribedUntilAt);
    if (Number.isFinite(untilMs) && nowMs > untilMs) return false;
  }
  return true;
};

export const LogicalSessionState = Schema.Struct({
  threadId: ThreadId,
  generation: PositiveInt,
  runners: Schema.Array(LogicalSessionRunner),
});
export type LogicalSessionState = typeof LogicalSessionState.Type;

/** What the other runners call the main thread's own agent and the quick voice agent. */
export const PRIMARY_RUNNER_NAME = "main" as const;
export const FAST_VOICE_RUNNER_NAME = "voice" as const;

export const RUNNER_CREATE_TOOL_NAME = "runner_create" as const;
export const RUNNER_UPDATE_TOOL_NAME = "runner_update" as const;
export const RUNNER_REMOVE_TOOL_NAME = "runner_remove" as const;
export const RUNNER_POST_TOOL_NAME = "runner_post" as const;
export const RUNNER_BOARD_TOOL_NAME = "runner_board" as const;

/** Names are kept in lower case; tools lower what an agent writes. */
export const LogicalRunnerName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/),
);
export type LogicalRunnerName = typeof LogicalRunnerName.Type;

export const LOGICAL_TURN_CONTEXT_KIND = "fork-logical-turn" as const;

/** Filled in by the server on each message to a runner; a value a client sends is replaced. */
export const LogicalTurnContextPayload = Schema.Struct({
  speakingPolicy: LogicalSpeakingPolicy,
  /** What the runner reads with the message. */
  prompt: Schema.String,
  /** What the runner had not read of the chat; it goes with the message when that is sent again. */
  missed: Schema.optional(Schema.String),
});
export type LogicalTurnContextPayload = typeof LogicalTurnContextPayload.Type;
