// @effect-diagnostics-next-line nodeBuiltinImport:off - guarded async opens need flags FileSystem does not expose.
import * as NodeFSP from "node:fs/promises";

import type { DashboardTask, TaskDashboardSnapshot } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as RcMap from "effect/RcMap";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { compareDashboardTasks, parseTaskFile, taskIdFromFilename } from "./parseTaskFile.ts";

export const TASK_BOARD_DIR_ENV = "T3CODE_TASK_BOARD_DIR";

const DEFAULT_POLL_INTERVAL = Duration.seconds(2);
const WATCH_DEBOUNCE = Duration.millis(80);
const MAX_TASK_FILE_BYTES = 1_048_576;
const UNCONFIGURED_SNAPSHOT: TaskDashboardSnapshot = { configured: false, tasks: [] };

export class TaskDashboard extends Context.Service<
  TaskDashboard,
  {
    readonly read: Effect.Effect<TaskDashboardSnapshot>;
    readonly changes: Stream.Stream<TaskDashboardSnapshot>;
  }
>()("t3/fork/taskDashboard/TaskDashboard") {}

/** Resolves `T3CODE_TASK_BOARD_DIR` from the server environment, expanding a leading `~`. */
export function resolveTaskBoardDir(
  env: Readonly<Record<string, string | undefined>>,
  pathService: Pick<Path.Path, "resolve">,
  homeDirectory: string,
): string | null {
  const raw = env[TASK_BOARD_DIR_ENV]?.trim();
  if (!raw) return null;
  if (raw === "~") {
    return pathService.resolve(env.HOME || homeDirectory);
  }
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return pathService.resolve(env.HOME || homeDirectory, raw.slice(2));
  }
  return pathService.resolve(raw);
}

interface FileStamp {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

interface CachedTaskEntry {
  readonly stamp: FileStamp;
  readonly task: DashboardTask | null;
}

interface BoardState {
  readonly seq: number;
  readonly snapshot: TaskDashboardSnapshot;
}

function toFileStamp(info: FileStamp): FileStamp {
  return {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
  };
}

function stampsEqual(left: FileStamp, right: FileStamp): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function tasksEqual(left: DashboardTask, right: DashboardTask): boolean {
  if (
    left.id !== right.id ||
    left.title !== right.title ||
    left.state !== right.state ||
    left.threadKey !== right.threadKey ||
    left.status !== right.status ||
    left.ask !== right.ask ||
    left.createdAt !== right.createdAt ||
    left.updatedAt !== right.updatedAt ||
    left.body !== right.body ||
    left.projects.length !== right.projects.length
  ) {
    return false;
  }
  for (let i = 0; i < left.projects.length; i++) {
    if (left.projects[i] !== right.projects[i]) return false;
  }
  return true;
}

function snapshotsEqual(left: TaskDashboardSnapshot, right: TaskDashboardSnapshot): boolean {
  if (left.configured !== right.configured || left.tasks.length !== right.tasks.length) {
    return false;
  }
  for (let i = 0; i < left.tasks.length; i++) {
    if (!tasksEqual(left.tasks[i]!, right.tasks[i]!)) return false;
  }
  return true;
}

/** Opens one file asynchronously without following symlinks and reads at most `maxBytes`. */
async function readTaskFileGuarded(
  filePath: string,
  maxBytes: number,
): Promise<{ readonly stamp: FileStamp; readonly content: string } | null> {
  let handle: NodeFSP.FileHandle;
  let expectedIdentity: { readonly dev: bigint; readonly ino: bigint } | null = null;
  try {
    if (NodeFSP.constants.O_NOFOLLOW === undefined) {
      const linkInfo = await NodeFSP.lstat(filePath, { bigint: true });
      if (!linkInfo.isFile()) return null;
      expectedIdentity = { dev: linkInfo.dev, ino: linkInfo.ino };
    }
    handle = await NodeFSP.open(
      filePath,
      NodeFSP.constants.O_RDONLY |
        (NodeFSP.constants.O_NOFOLLOW ?? 0) |
        (NodeFSP.constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (
      !info.isFile() ||
      info.size > BigInt(maxBytes) ||
      (expectedIdentity !== null &&
        (info.dev !== expectedIdentity.dev || info.ino !== expectedIdentity.ino))
    ) {
      return null;
    }
    const expectedBytes = Number(info.size);
    const chunkSize = Math.max(1, Math.min(expectedBytes > 0 ? expectedBytes : 4096, 65_536));
    const scratch = Buffer.allocUnsafe(chunkSize);
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const limit = Math.min(scratch.length, maxBytes - total + 1);
      const { bytesRead } = await handle.read(scratch, 0, limit, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return {
      stamp: toFileStamp(info),
      content: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total)),
    };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

export function makeLayer(options?: {
  readonly pollInterval?: Duration.Input;
}): Layer.Layer<TaskDashboard, never, FileSystem.FileSystem | Path.Path> {
  const pollInterval = options?.pollInterval ?? DEFAULT_POLL_INTERVAL;
  return Layer.effect(
    TaskDashboard,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const env = yield* HostProcess.Environment;
      const homeDirectory = yield* HostProcess.HomeDirectory;
      const tasksDir = resolveTaskBoardDir(env, pathService, homeDirectory);

      if (tasksDir === null) {
        return TaskDashboard.of({
          read: Effect.succeed(UNCONFIGURED_SNAPSHOT),
          changes: Stream.concat(Stream.make(UNCONFIGURED_SNAPSHOT), Stream.never),
        });
      }

      const loadSnapshot = Effect.fn("TaskDashboard.loadSnapshot")(function* (
        cache: Map<string, CachedTaskEntry>,
      ) {
        const entries = yield* fileSystem.readDirectory(tasksDir).pipe(
          Effect.catch((error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed<ReadonlyArray<string>>([])
              : Effect.logWarning("Task dashboard directory read failed", {
                  tasksDir,
                  error,
                }).pipe(Effect.as<ReadonlyArray<string>>([])),
          ),
        );

        const seen = new Set<string>();
        const tasks: DashboardTask[] = [];
        for (const name of entries) {
          const stem = taskIdFromFilename(name);
          if (stem === null) continue;
          seen.add(name);
          const filePath = pathService.join(tasksDir, name);
          const lstatInfo = yield* Effect.promise(() =>
            NodeFSP.lstat(filePath, { bigint: true }).catch(() => null),
          );
          if (
            lstatInfo === null ||
            !lstatInfo.isFile() ||
            lstatInfo.size > BigInt(MAX_TASK_FILE_BYTES)
          ) {
            cache.delete(name);
            continue;
          }
          const lstatStamp = toFileStamp(lstatInfo);
          const cached = cache.get(name);
          if (cached !== undefined && stampsEqual(cached.stamp, lstatStamp)) {
            if (cached.task !== null) tasks.push(cached.task);
            continue;
          }
          const readResult = yield* Effect.promise(() =>
            readTaskFileGuarded(filePath, MAX_TASK_FILE_BYTES),
          );
          if (readResult === null) {
            cache.delete(name);
            continue;
          }
          const parsed = parseTaskFile(readResult.content, stem);
          cache.set(name, { stamp: readResult.stamp, task: parsed });
          if (parsed !== null) tasks.push(parsed);
        }
        for (const cachedName of cache.keys()) {
          if (!seen.has(cachedName)) cache.delete(cachedName);
        }
        tasks.sort(compareDashboardTasks);
        return { configured: true, tasks } satisfies TaskDashboardSnapshot;
      });

      const acquireBoard = Effect.fn("TaskDashboard.acquireBoard")(function* (_key: "board") {
        const cache = new Map<string, CachedTaskEntry>();
        const initial = yield* loadSnapshot(cache);
        const stateRef = yield* Ref.make<BoardState>({ seq: 0, snapshot: initial });
        // Sliding(1) drops superseded snapshots for slow or suspended subscribers instead of
        // queueing an unbounded backlog of full Markdown task bodies in server memory.
        const updates = yield* PubSub.sliding<BoardState>(1);
        const refreshSemaphore = yield* Semaphore.make(1);

        const refresh = refreshSemaphore.withPermits(1)(
          Effect.gen(function* () {
            const next = yield* loadSnapshot(cache);
            const published = yield* Ref.modify(stateRef, (current) => {
              if (snapshotsEqual(current.snapshot, next)) {
                return [Option.none<BoardState>(), current] as const;
              }
              const updated: BoardState = { seq: current.seq + 1, snapshot: next };
              return [Option.some(updated), updated] as const;
            });
            if (Option.isSome(published)) {
              yield* PubSub.publish(updates, published.value).pipe(Effect.asVoid);
            }
          }),
        );

        yield* Effect.forever(
          fileSystem.watch(tasksDir).pipe(
            Stream.debounce(WATCH_DEBOUNCE),
            Stream.runForEach(() => refresh),
            Effect.andThen(Effect.sleep(pollInterval)),
            Effect.catch(() => Effect.sleep(pollInterval)),
          ),
        ).pipe(Effect.forkScoped);

        yield* Effect.forever(Effect.sleep(pollInterval).pipe(Effect.andThen(refresh))).pipe(
          Effect.forkScoped,
        );

        return { stateRef, updates } as const;
      });

      // Single shared watcher acquired on first subscriber and torn down when the last subscriber
      // disconnects, so an unused board holds no watcher, cache, or poll fiber.
      const boardRef = yield* RcMap.make({ lookup: acquireBoard });

      const read = Effect.suspend(() => loadSnapshot(new Map()));
      const changes = Stream.unwrap(
        Effect.gen(function* () {
          const board = yield* RcMap.get(boardRef, "board");
          const subscription = yield* PubSub.subscribe(board.updates);
          const current = yield* Ref.get(board.stateRef);
          return Stream.concat(
            Stream.make(current.snapshot),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((update) => update.seq > current.seq),
              Stream.map((update) => update.snapshot),
            ),
          );
        }),
      );

      return TaskDashboard.of({ read, changes });
    }),
  );
}

export const layer: Layer.Layer<TaskDashboard, never, FileSystem.FileSystem | Path.Path> =
  makeLayer();
