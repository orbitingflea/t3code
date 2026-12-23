import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as SqlClient from "effect/sql/SqlClient";
import { Flag } from "effect/cli";

const NON_TRANSCRIPT_THREAD_EVENT_TYPES = ["thread.deleted", "provider-session.detached"] as const;

const VerifiedEventSequenceSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const PlainObjectSchema = Schema.Unknown.check(
  Schema.makeFilter(
    (value): value is Readonly<Record<string, unknown>> =>
      typeof value === "object" && value !== null && !Array.isArray(value),
  ),
);

export const VerifiedPruneTargetsRecordSchema = PlainObjectSchema.pipe(
  Schema.decodeTo(
    Schema.Record(Schema.String, VerifiedEventSequenceSchema).check(
      Schema.makeFilter((record) =>
        Object.keys(record).every((key) => key.length > 0 && key.trim() === key),
      ),
    ),
    SchemaTransformation.passthrough({ strict: false }),
  ),
);

type VerifiedPruneTargetsRecord = typeof VerifiedPruneTargetsRecordSchema.Type;
export type VerifiedPruneTargets = ReadonlyMap<string, number>;

const decodeVerifiedPruneTargetsJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(VerifiedPruneTargetsRecordSchema),
);

export class VerifiedPruneTargetsError extends Schema.TaggedError<VerifiedPruneTargetsError>()(
  "VerifiedPruneTargetsError",
  {
    path: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const verifiedTargetsFlag = Flag.String("verified-targets-file").pipe(
  Flag.withDescription(
    "Path to a JSON object mapping pre-verified thread IDs to their verified event sequence; restricts pruning strictly to listed threads whose event sequence has not advanced.",
  ),
  Flag.optional,
);

export const verifiedPruneTargetsFromRecord = (
  record: VerifiedPruneTargetsRecord,
): VerifiedPruneTargets => new Map(Object.entries(record));

export const verifiedPruneTargetsToRecord = (
  targets: VerifiedPruneTargets,
): VerifiedPruneTargetsRecord => Object.fromEntries(targets);

/** Reads and validates a JSON object mapping verified thread IDs to non-negative integer event sequences. */
export const readVerifiedPruneTargetsFile = Effect.fn("VerifiedPruneTargets.readFile")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(filePath).pipe(
    Effect.mapError(
      (cause) =>
        new VerifiedPruneTargetsError({
          path: filePath,
          detail: `Could not read verified targets file ${filePath}: ${String(cause)}`,
        }),
    ),
  );
  const record = yield* decodeVerifiedPruneTargetsJson(raw).pipe(
    Effect.mapError(
      (cause) =>
        new VerifiedPruneTargetsError({
          path: filePath,
          detail: `Invalid verified targets JSON in ${filePath} (expected a JSON object mapping non-empty thread IDs to non-negative integer event sequences): ${String(cause)}`,
        }),
    ),
  );
  return verifiedPruneTargetsFromRecord(record);
});

export const readVerifiedPruneTargetsOption = Effect.fn("VerifiedPruneTargets.readOption")(
  function* (filePath: Option.Option<string>) {
    if (Option.isNone(filePath)) return undefined;
    return yield* readVerifiedPruneTargetsFile(filePath.value);
  },
);

/** Returns a thread's latest transcript-relevant event sequence, matching store-sync versioning. */
export const readThreadTranscriptEventSequence = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  const rows = yield* sql<{ readonly max_sequence: number }>`
    SELECT COALESCE(MAX(sequence), 0) AS max_sequence
    FROM orchestration_events
    WHERE aggregate_kind = 'thread'
      AND stream_id = ${threadId}
      AND event_type NOT IN ${sql.in(NON_TRANSCRIPT_THREAD_EVENT_TYPES)}
  `;
  return rows[0]?.max_sequence ?? 0;
});

/** Returns true when no allowlist is set, or when the thread is listed and its event sequence has not advanced. */
export const isThreadVerifiedAtSequence = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  verifiedTargets: VerifiedPruneTargets | undefined,
) {
  if (verifiedTargets === undefined) return true;
  const verifiedSequence = verifiedTargets.get(threadId);
  if (
    verifiedSequence === undefined ||
    !Number.isSafeInteger(verifiedSequence) ||
    verifiedSequence < 0
  ) {
    return false;
  }
  const currentSequence = yield* readThreadTranscriptEventSequence(sql, threadId);
  return currentSequence <= verifiedSequence;
});
