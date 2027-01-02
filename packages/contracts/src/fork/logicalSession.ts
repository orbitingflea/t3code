import { NonNegativeInt, PositiveInt, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

export const LogicalRunnerId = Schema.NonEmptyString.pipe(Schema.brand("LogicalRunnerId"));
export type LogicalRunnerId = typeof LogicalRunnerId.Type;

export const PRIMARY_RUNNER_ID = LogicalRunnerId.make("primary");
export const FAST_VOICE_RUNNER_ID = LogicalRunnerId.make("fast");

export const LogicalRunnerRole = Schema.Literals(["primary", "fast", "worker"]);
export type LogicalRunnerRole = typeof LogicalRunnerRole.Type;

export const LogicalRunnerStatus = Schema.Literals(["active", "stopped", "retired"]);
export type LogicalRunnerStatus = typeof LogicalRunnerStatus.Type;

export const LogicalSpeakingPolicy = Schema.Literals([
  "direct",
  "prefix_speak_silent",
  "tool_only",
]);
export type LogicalSpeakingPolicy = typeof LogicalSpeakingPolicy.Type;

export const LogicalSessionRunner = Schema.Struct({
  threadId: ThreadId,
  runnerId: LogicalRunnerId,
  role: LogicalRunnerRole,
  physicalThreadId: ThreadId,
  generation: PositiveInt,
  cursorSeq: NonNegativeInt,
  acknowledgedSeq: NonNegativeInt,
  status: LogicalRunnerStatus,
});
export type LogicalSessionRunner = typeof LogicalSessionRunner.Type;

export const LogicalSessionState = Schema.Struct({
  threadId: ThreadId,
  generation: PositiveInt,
  runners: Schema.Array(LogicalSessionRunner),
});
export type LogicalSessionState = typeof LogicalSessionState.Type;
