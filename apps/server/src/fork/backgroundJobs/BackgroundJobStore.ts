import { ThreadId } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const JOBS_DIR_NAME = "jobs";
const JOB_RECORD_FILE = "job.json";
export const JOB_LOG_FILE = "out.log";
export const JOB_EXIT_FILE = "exit";

const JOB_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const EXIT_CODE_PATTERN = /^-?\d+$/;

const DEFAULT_TAIL_MAX_BYTES = 4096;
const DEFAULT_TAIL_MAX_LINES = 40;

export const BackgroundJobRecord = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  command: Schema.String,
  cwd: Schema.String,
  name: Schema.optional(Schema.String),
  unit: Schema.optional(Schema.String),
  pid: Schema.optional(Schema.Number),
  limits: Schema.optional(
    Schema.Struct({
      timeoutSeconds: Schema.Number,
      memoryMiB: Schema.Number,
      maxTimeoutSeconds: Schema.Number,
      maxMemoryMiB: Schema.Number,
    }),
  ),
  foregroundLog: Schema.optional(Schema.Boolean),
  limitFailure: Schema.optional(Schema.String),
  startedAt: Schema.String,
  exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
  finishedAt: Schema.optional(Schema.String),
  stoppedAt: Schema.optional(Schema.String),
  deliveredAt: Schema.optional(Schema.String),
});
export type BackgroundJobRecord = typeof BackgroundJobRecord.Type;

const BackgroundJobRecordJson = Schema.fromJsonString(BackgroundJobRecord);
const decodeRecordJson = Schema.decodeUnknownEffect(BackgroundJobRecordJson);
const encodeRecordJson = Schema.encodeEffect(BackgroundJobRecordJson);

export interface BackgroundJobPaths {
  readonly dir: string;
  readonly recordPath: string;
  readonly logPath: string;
  readonly exitPath: string;
}

export function isValidBackgroundJobId(id: string): boolean {
  return JOB_ID_PATTERN.test(id);
}

export function makeBackgroundJobStore(input: {
  readonly stateDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  const { fileSystem, path } = input;
  const jobsRoot = path.join(input.stateDir, JOBS_DIR_NAME);

  const jobPaths = (id: string): BackgroundJobPaths | undefined => {
    if (!isValidBackgroundJobId(id)) return undefined;
    const dir = path.join(jobsRoot, id);
    return {
      dir,
      recordPath: path.join(dir, JOB_RECORD_FILE),
      logPath: path.join(dir, JOB_LOG_FILE),
      exitPath: path.join(dir, JOB_EXIT_FILE),
    };
  };

  const writeRecord = Effect.fn("BackgroundJobStore.writeRecord")(function* (
    record: BackgroundJobRecord,
  ) {
    const paths = jobPaths(record.id);
    if (paths === undefined) {
      return yield* Effect.die(`Invalid background job id: ${record.id}`);
    }
    const json = yield* encodeRecordJson(record);
    yield* writeFileStringAtomically({
      filePath: paths.recordPath,
      contents: `${json}\n`,
    });
  });

  // Called on the periodic 2s reactor sweep; untraced to avoid flooding rotating trace logs.
  const readRecord = Effect.fnUntraced(function* (id: string) {
    const paths = jobPaths(id);
    if (paths === undefined) return undefined;
    const raw = yield* fileSystem.readFileString(paths.recordPath).pipe(Effect.option);
    if (Option.isNone(raw)) return undefined;
    const decoded = yield* decodeRecordJson(raw.value).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("background-jobs.corrupt-record", { id, cause }),
      ),
      Effect.option,
    );
    if (Option.isNone(decoded)) return undefined;
    if (decoded.value.id !== id) return undefined;
    return decoded.value;
  });

  // Called on the periodic 2s reactor sweep; untraced to avoid flooding rotating trace logs.
  const listRecords = Effect.fnUntraced(function* () {
    const entries = yield* fileSystem
      .readDirectory(jobsRoot)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const records: Array<BackgroundJobRecord> = [];
    for (const entry of entries) {
      if (!isValidBackgroundJobId(entry)) continue;
      const record = yield* readRecord(entry);
      if (record !== undefined) records.push(record);
    }
    return records;
  });

  // Called on the periodic 2s reactor sweep; untraced to avoid flooding rotating trace logs.
  const readExitCode = Effect.fnUntraced(function* (id: string) {
    const paths = jobPaths(id);
    if (paths === undefined) return Option.none<number>();
    const raw = yield* fileSystem.readFileString(paths.exitPath).pipe(Effect.option);
    if (Option.isNone(raw)) return Option.none<number>();
    const trimmed = raw.value.trim();
    if (!EXIT_CODE_PATTERN.test(trimmed)) return Option.none<number>();
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? Option.some(parsed) : Option.none<number>();
  });

  const readLogTail = Effect.fn("BackgroundJobStore.readLogTail")(function* (
    id: string,
    options?: { readonly maxBytes?: number; readonly maxLines?: number },
  ) {
    const paths = jobPaths(id);
    if (paths === undefined) return "";
    const maxBytes = options?.maxBytes ?? DEFAULT_TAIL_MAX_BYTES;
    const maxLines = options?.maxLines ?? DEFAULT_TAIL_MAX_LINES;
    const chunk = yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(paths.logPath, { flag: "r" });
        const info = yield* file.stat;
        const size = Number(info.size);
        if (!Number.isFinite(size) || size <= 0) return { text: "", truncated: false };
        const start = Math.max(0, size - maxBytes);
        const length = size - start;
        const bytes = yield* file.readAlloc(length, { position: BigInt(start) });
        if (Option.isNone(bytes)) return { text: "", truncated: false };
        return {
          text: new TextDecoder("utf-8", { fatal: false }).decode(bytes.value),
          truncated: start > 0,
        };
      }),
    ).pipe(Effect.orElseSucceed(() => ({ text: "", truncated: false })));

    let text = chunk.text.replaceAll("\r\n", "\n");
    if (chunk.truncated) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline >= 0 && firstNewline < text.length - 1) {
        text = text.slice(firstNewline + 1);
      }
    }
    const lines = text.split("\n");
    // Drop a single trailing empty entry caused by a terminating newline.
    if (lines.length > 0 && lines.at(-1) === "") lines.pop();
    if (lines.length <= maxLines) return lines.join("\n");
    return lines.slice(-maxLines).join("\n");
  });

  return {
    jobsRoot,
    jobPaths,
    writeRecord,
    readRecord,
    listRecords,
    readExitCode,
    readLogTail,
  };
}

export type BackgroundJobStore = ReturnType<typeof makeBackgroundJobStore>;
