// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous opaque digest for thread rollup versioning.
import * as NodeCrypto from "node:crypto";

import {
  type AnytaskSnapshot,
  AnytaskState,
  type AnytaskSummary,
  AnytaskTaskId,
  type AnytaskTaskReadResult,
  rollupAnytaskThreadStatuses,
} from "@t3tools/contracts/fork/anytaskDashboard";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const CLI_TIMEOUT_MS = 10_000;
const MAX_LIST_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_SHOW_STDOUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 4096;
const MAX_ERROR_MESSAGE_CHARS = 240;
const DONE_PER_FILTER_RESERVE = 10;
const MAX_CONCURRENT_READ_TASKS = 4;

export const MAX_WIRE_ACTIVE_TASKS = 500;
export const MAX_WIRE_DONE_TASKS = 200;

const UNAVAILABLE_MESSAGE = "Install anytask and ensure it is on PATH to view tasks on this host.";
const ACTIVE_ONLY_FALLBACK_MESSAGE =
  "Showing active tasks only because the archived task list exceeded the size limit.";

const ACTIVE_STATE_PRIORITY: Record<AnytaskSummary["state"], number> = {
  blocked: 0,
  in_progress: 1,
  todo: 2,
  done: 3,
};

const UNAVAILABLE_REFRESH_INTERVAL = Duration.seconds(30);

/** The board now, then each changed read; it is not read again while `isAppOnScreen` is false. */
export const boardChanges = (
  read: Effect.Effect<AnytaskSnapshot>,
  isAppOnScreen: Effect.Effect<boolean>,
  refreshInterval: Duration.Input,
  wake?: Effect.Effect<void>,
): Stream.Stream<AnytaskSnapshot> =>
  Stream.unfold(undefined as Duration.Input | undefined, (delay) => {
    const waitOnScreen = (trigger: Effect.Effect<void>) =>
      trigger.pipe(
        Effect.andThen(isAppOnScreen),
        Effect.repeat({ until: (onScreen) => onScreen }),
        Effect.asVoid,
      );
    const nextRead =
      delay === undefined
        ? read
        : (wake === undefined
            ? waitOnScreen(Effect.sleep(delay))
            : Effect.raceFirst(waitOnScreen(Effect.sleep(delay)), waitOnScreen(wake))
          ).pipe(Effect.andThen(read));
    return nextRead.pipe(
      Effect.map(
        (board) =>
          [
            board,
            board.status === "unavailable" ? UNAVAILABLE_REFRESH_INTERVAL : refreshInterval,
          ] as const,
      ),
    );
  }).pipe(Stream.changes);

const RawAnytaskTask = Schema.Struct({
  id: AnytaskTaskId,
  title: Schema.String,
  // Older anytask builds omit `overview`; newer builds emit `string | null`.
  overview: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: AnytaskState,
  projects: Schema.Array(Schema.String),
  thread_key: Schema.NullOr(Schema.String),
  status: Schema.NullOr(Schema.String),
  ask: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  updated_at: Schema.String,
  body: Schema.String,
});
type RawAnytaskTask = typeof RawAnytaskTask.Type;

const decodeRawTaskList = Schema.decodeUnknownExit(
  Schema.fromJsonString(Schema.Array(RawAnytaskTask)),
);
const decodeRawTask = Schema.decodeUnknownExit(Schema.fromJsonString(RawAnytaskTask));

class OutputSizeLimitError extends Schema.TaggedError<
  OutputSizeLimitError,
  { readonly brand: unique symbol }
>()("OutputSizeLimitError", {}) {}

export type AnytaskCliResult =
  | { readonly _tag: "ok"; readonly stdout: string }
  | { readonly _tag: "unavailable" }
  | { readonly _tag: "size_limit"; readonly message: string }
  | { readonly _tag: "error"; readonly message: string; readonly stderr?: string };

export interface AnytaskCliRunner {
  readonly run: (
    args: ReadonlyArray<string>,
    options: { readonly maxBytes: number; readonly timeoutMs: number },
  ) => Effect.Effect<AnytaskCliResult>;
}

export interface AnytaskBoardShape {
  readonly getBoard: Effect.Effect<AnytaskSnapshot>;
  readonly getThreadRollup: (knownRollupVersion?: string) => Effect.Effect<AnytaskSnapshot>;
  readonly readTask: (id: AnytaskTaskId) => Effect.Effect<AnytaskTaskReadResult>;
}

export class AnytaskBoard extends Context.Service<AnytaskBoard, AnytaskBoardShape>()(
  "t3/fork/anytask/AnytaskBoard",
) {}

function sanitizeMessage(raw: string, fallback: string): string {
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length === 0) return fallback;
  return compact.length <= MAX_ERROR_MESSAGE_CHARS
    ? compact
    : `${compact.slice(0, MAX_ERROR_MESSAGE_CHARS - 1)}…`;
}

function isTaskNotFoundStderr(stderr: string | undefined, id: AnytaskTaskId): boolean {
  if (!stderr) return false;
  return new RegExp(`^anytask:\\s*task not found:\\s*${id}$`, "im").test(stderr.trim());
}

export function buildCliEnv(
  baseEnv: NodeJS.ProcessEnv,
  explicitBin: boolean,
  home: string,
  pathService: Path.Path,
  platform: NodeJS.Platform,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) result[key] = value;
  }
  // anytask writes unescaped Unicode JSON; force UTF-8 on piped stdout across all platforms.
  result.PYTHONUTF8 = "1";
  result.PYTHONIOENCODING = "utf-8";
  if (explicitBin) return result;
  const resolvedHome = result.HOME?.trim() || home;
  if (!resolvedHome) return result;
  const delimiter = platform === "win32" ? ";" : ":";
  const localBin = pathService.join(resolvedHome, ".local", "bin");
  const pathKey = Object.keys(result).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = result[pathKey] ?? "";
  const parts = currentPath.split(delimiter).filter((part) => part.length > 0);
  if (parts.includes(localBin)) return result;
  result[pathKey] = currentPath.length > 0 ? `${currentPath}${delimiter}${localBin}` : localBin;
  return result;
}

function collectBoundedBytes<E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
  failOnLimit: boolean,
): Effect.Effect<Uint8Array, E | OutputSizeLimitError> {
  return Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    return Stream.runForEach(stream, (chunk) => {
      if (total + chunk.byteLength > maxBytes) {
        if (failOnLimit) return Effect.fail(new OutputSizeLimitError());
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          total += remaining;
        }
        return Effect.void;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
      return Effect.void;
    }).pipe(
      Effect.map(() => {
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return merged;
      }),
    );
  });
}

export const makeCliRunner = Effect.fn("AnytaskBoard.makeCliRunner")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pathService = yield* Path.Path;
  const hostHome = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const decoder = new TextDecoder();

  const run: AnytaskCliRunner["run"] = (args, { maxBytes, timeoutMs }) =>
    Effect.scoped(
      Effect.gen(function* () {
        // Read HostProcess.Environment per call so post-startup PATH refreshes take effect.
        const baseEnv = yield* HostProcess.Environment;
        const configuredBin = baseEnv.T3CODE_ANYTASK_BIN?.trim();
        const command = configuredBin || "anytask";
        const env = buildCliEnv(baseEnv, Boolean(configuredBin), hostHome, pathService, platform);
        const spawnCommand = yield* resolveSpawnCommand(command, args, { env, extendEnv: false });

        const handle = yield* spawner.spawn(
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            env,
            extendEnv: false,
            shell: spawnCommand.shell,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            forceKillAfter: "2 seconds",
          }),
        );
        const [stdoutBytes, stderrBytes, exitCode] = yield* Effect.all(
          [
            collectBoundedBytes(handle.stdout, maxBytes, true),
            collectBoundedBytes(handle.stderr, MAX_STDERR_BYTES, false),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        const stderr = decoder.decode(stderrBytes).trim();
        if (exitCode === 0) {
          return { _tag: "ok", stdout: decoder.decode(stdoutBytes) } as const;
        }
        return {
          _tag: "error",
          message: sanitizeMessage(stderr, `anytask exited with status ${exitCode}.`),
          stderr,
        } as const;
      }),
    ).pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.map(
        Option.getOrElse((): AnytaskCliResult => ({
          _tag: "error",
          message: "anytask command timed out.",
        })),
      ),
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed({ _tag: "unavailable" } as const),
      ),
      Effect.catchReason("PlatformError", "PermissionDenied", () =>
        Effect.succeed({ _tag: "unavailable" } as const),
      ),
      Effect.catchTags({
        OutputSizeLimitError: () =>
          Effect.succeed({
            _tag: "size_limit",
            message: "anytask output exceeded size limit.",
          } as const),
        PlatformError: (error) =>
          Effect.succeed({
            _tag: "error",
            message: sanitizeMessage(error.message, "Failed to start anytask."),
          } as const),
      }),
    );

  return { run } satisfies AnytaskCliRunner;
});

function taskIdNumber(id: AnytaskTaskId): number {
  return Number.parseInt(id.slice(2), 10);
}

function fractionalSecondDigits(isoTimestamp: string): string {
  const match = /\.(\d+)/.exec(isoTimestamp);
  return (match?.[1] ?? "").padEnd(9, "0").slice(0, 9);
}

function compareSummaries(left: AnytaskSummary, right: AnytaskSummary): number {
  const leftMs = Date.parse(left.updatedAt);
  const rightMs = Date.parse(right.updatedAt);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) {
    if (rightMs !== leftMs) return rightMs - leftMs;
    const subMsDiff = fractionalSecondDigits(right.updatedAt).localeCompare(
      fractionalSecondDigits(left.updatedAt),
    );
    if (subMsDiff !== 0) return subMsDiff;
  }
  return taskIdNumber(left.id) - taskIdNumber(right.id);
}

function compareActiveSummaries(left: AnytaskSummary, right: AnytaskSummary): number {
  const priorityDiff = ACTIVE_STATE_PRIORITY[left.state] - ACTIVE_STATE_PRIORITY[right.state];
  if (priorityDiff !== 0) return priorityDiff;
  return compareSummaries(left, right);
}

function toSummary(raw: RawAnytaskTask): AnytaskSummary {
  return {
    id: raw.id,
    title: raw.title,
    overview: raw.overview ?? null,
    state: raw.state,
    projects: raw.projects,
    threadKey: raw.thread_key,
    status: raw.status,
    ask: raw.ask,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    hasBody: raw.body.trim().length > 0,
  };
}

/**
 * Selects up to `MAX_WIRE_DONE_TASKS` newest done summaries while reserving up to 10 recent items
 * per project (round-robin) so a high-volume project does not evict quieter projects' completions.
 */
function selectWireDoneTasks(sortedDone: ReadonlyArray<AnytaskSummary>): Array<AnytaskSummary> {
  if (sortedDone.length <= MAX_WIRE_DONE_TASKS) return [...sortedDone];
  const selected = new Map<string, AnytaskSummary>();
  const byProject = new Map<string, Array<AnytaskSummary>>();
  for (const task of sortedDone) {
    for (const project of task.projects) {
      let bucket = byProject.get(project);
      if (bucket === undefined) {
        bucket = [];
        byProject.set(project, bucket);
      }
      if (bucket.length < DONE_PER_FILTER_RESERVE) bucket.push(task);
    }
  }
  const projectBuckets = Array.from(byProject.entries())
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([, items]) => items);
  // First guarantee every project at least its newest completion before reserving global top 10.
  for (const bucket of projectBuckets) {
    if (selected.size >= MAX_WIRE_DONE_TASKS) break;
    const newest = bucket[0];
    if (newest !== undefined) selected.set(newest.id, newest);
  }
  for (const task of sortedDone.slice(0, DONE_PER_FILTER_RESERVE)) {
    if (selected.size >= MAX_WIRE_DONE_TASKS) break;
    selected.set(task.id, task);
  }
  for (
    let rank = 1;
    rank < DONE_PER_FILTER_RESERVE && selected.size < MAX_WIRE_DONE_TASKS;
    rank += 1
  ) {
    for (const bucket of projectBuckets) {
      if (selected.size >= MAX_WIRE_DONE_TASKS) break;
      const candidate = bucket[rank];
      if (candidate !== undefined) selected.set(candidate.id, candidate);
    }
  }
  for (const task of sortedDone) {
    if (selected.size >= MAX_WIRE_DONE_TASKS) break;
    selected.set(task.id, task);
  }
  return Array.from(selected.values()).toSorted(compareSummaries);
}

const emptySnapshot = (status: "unavailable" | "error", message: string): AnytaskSnapshot => ({
  status,
  tasks: [],
  totalDoneCount: 0,
  threadRollup: null,
  message,
});
const UNAVAILABLE_SNAPSHOT = emptySnapshot("unavailable", UNAVAILABLE_MESSAGE);

function buildReadySnapshot(
  rawTasks: ReadonlyArray<RawAnytaskTask>,
  doneOmitted: boolean,
): AnytaskSnapshot {
  const active: Array<AnytaskSummary> = [];
  const done: Array<AnytaskSummary> = [];
  const allSummaries: Array<AnytaskSummary> = [];
  for (const raw of rawTasks) {
    const summary = toSummary(raw);
    allSummaries.push(summary);
    if (summary.state === "done") {
      done.push(summary);
    } else {
      active.push(summary);
    }
  }
  const sortedActive = active.toSorted(compareActiveSummaries).slice(0, MAX_WIRE_ACTIVE_TASKS);
  const sortedDone = done.toSorted(compareSummaries);
  return {
    status: "ready",
    tasks: [...sortedActive, ...selectWireDoneTasks(sortedDone)],
    totalDoneCount: doneOmitted ? null : sortedDone.length,
    threadRollup: rollupAnytaskThreadStatuses(allSummaries),
    message: doneOmitted ? ACTIVE_ONLY_FALLBACK_MESSAGE : null,
  };
}

function buildRollupSnapshot(
  rawTasks: ReadonlyArray<RawAnytaskTask>,
  knownRollupVersion?: string,
): AnytaskSnapshot {
  const threadRollup = rollupAnytaskThreadStatuses(
    rawTasks.map((raw) => ({ state: raw.state, threadKey: raw.thread_key })),
  );
  const rollupVersion = NodeCrypto.hash("sha256", JSON.stringify(threadRollup), "hex");
  if (knownRollupVersion !== undefined && knownRollupVersion === rollupVersion) {
    return {
      status: "ready",
      tasks: [],
      totalDoneCount: null,
      threadRollup: null,
      rollupVersion,
      unchanged: true,
      message: null,
    };
  }
  return {
    status: "ready",
    tasks: [],
    totalDoneCount: null,
    threadRollup,
    rollupVersion,
    message: null,
  };
}

const makeAnytaskBoard = Effect.fn("AnytaskBoard.make")(function* (runner: AnytaskCliRunner) {
  const listSemaphore = yield* Semaphore.make(1);
  const showSemaphore = yield* Semaphore.make(MAX_CONCURRENT_READ_TASKS);

  const runList = (args: ReadonlyArray<string>) =>
    runner.run(["list", ...args, "--json"], {
      maxBytes: MAX_LIST_STDOUT_BYTES,
      timeoutMs: CLI_TIMEOUT_MS,
    });

  const listTasks = (
    buildReady: (rawTasks: ReadonlyArray<RawAnytaskTask>, doneOmitted: boolean) => AnytaskSnapshot,
  ) =>
    listSemaphore.withPermits(1)(
      Effect.gen(function* () {
        let result = yield* runList(["--all"]);
        // Huge archived done bodies should not block showing active tasks.
        const doneOmitted = result._tag === "size_limit";
        if (doneOmitted) result = yield* runList([]);
        if (result._tag === "unavailable") return UNAVAILABLE_SNAPSHOT;
        if (result._tag !== "ok") return emptySnapshot("error", result.message);
        const decoded = decodeRawTaskList(result.stdout);
        return decoded._tag === "Failure"
          ? emptySnapshot("error", "anytask returned invalid JSON.")
          : buildReady(decoded.value, doneOmitted);
      }),
    );

  const getBoard: AnytaskBoardShape["getBoard"] = listTasks(buildReadySnapshot).pipe(
    Effect.withSpan("AnytaskBoard.getBoard"),
  );

  const getThreadRollup: AnytaskBoardShape["getThreadRollup"] = Effect.fn(
    "AnytaskBoard.getThreadRollup",
  )((knownRollupVersion?: string) =>
    listTasks((rawTasks) => buildRollupSnapshot(rawTasks, knownRollupVersion)),
  );

  const readTask: AnytaskBoardShape["readTask"] = Effect.fn("AnytaskBoard.readTask")(function* (
    id: AnytaskTaskId,
  ) {
    const result = yield* showSemaphore.withPermits(1)(
      runner.run(["show", "--json", "--", id], {
        maxBytes: MAX_SHOW_STDOUT_BYTES,
        timeoutMs: CLI_TIMEOUT_MS,
      }),
    );
    if (result._tag === "unavailable") {
      return { status: "error", detail: null, message: UNAVAILABLE_MESSAGE };
    }
    if (result._tag !== "ok") {
      if (result._tag === "error" && isTaskNotFoundStderr(result.stderr, id)) {
        return { status: "not_found", detail: null, message: null };
      }
      return { status: "error", detail: null, message: result.message };
    }
    const decoded = decodeRawTask(result.stdout);
    if (decoded._tag === "Failure") {
      return {
        status: "error",
        detail: null,
        message: "anytask returned invalid task JSON.",
      };
    }
    const task = decoded.value;
    return {
      status: "ok",
      detail: { id: task.id, updatedAt: task.updated_at, body: task.body },
      message: null,
    };
  });

  return AnytaskBoard.of({ getBoard, getThreadRollup, readTask });
});

export function layerFromRunner(runner: AnytaskCliRunner): Layer.Layer<AnytaskBoard> {
  return Layer.effect(AnytaskBoard, makeAnytaskBoard(runner));
}

export const layer: Layer.Layer<
  AnytaskBoard,
  never,
  ChildProcessSpawner.ChildProcessSpawner | Path.Path
> = Layer.effect(AnytaskBoard, makeCliRunner().pipe(Effect.flatMap(makeAnytaskBoard)));

const unavailable = AnytaskBoard.of({
  getBoard: Effect.succeed(UNAVAILABLE_SNAPSHOT),
  getThreadRollup: Effect.fn("AnytaskBoard.getThreadRollupUnavailable")(() =>
    Effect.succeed(UNAVAILABLE_SNAPSHOT),
  ),
  readTask: Effect.fn("AnytaskBoard.readTaskUnavailable")(() =>
    Effect.succeed({ status: "error" as const, detail: null, message: UNAVAILABLE_MESSAGE }),
  ),
});

export const orUnavailable = Effect.serviceOption(AnytaskBoard).pipe(
  Effect.map(Option.getOrElse(() => unavailable)),
);
