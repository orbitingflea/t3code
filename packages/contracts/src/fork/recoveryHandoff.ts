import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";

const recoveryIdentity = {
  previousNativeThreadId: TrimmedNonEmptyString,
  nativeThreadId: TrimmedNonEmptyString,
  reason: Schema.Literals([
    "native_session_not_found",
    "resume_failed",
    "native_session_lost_on_start",
    "uncertain_history_delivery",
    "native_session_lacks_kept_turns",
    "rejected_native_history",
    "handoff_budget_exhausted",
  ]),
};

export const SessionRecovery = Schema.Union([
  Schema.Struct({
    ...recoveryIdentity,
    status: Schema.Literals(["waiting", "pending", "deferred", "failed"]),
  }),
  Schema.Struct({
    ...recoveryIdentity,
    status: Schema.Literals(["inline", "injected"]),
    deliveredItemCount: NonNegativeInt,
    omittedItemCount: NonNegativeInt,
  }),
]);
