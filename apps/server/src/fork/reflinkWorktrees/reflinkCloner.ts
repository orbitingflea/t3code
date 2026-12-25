import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as CheckoutCloner from "../../vcs/CheckoutCloner.ts";
import { WorktreeDeduperCommand } from "./worktreeDeduper.ts";

const MAX_STDERR_CHARS = 4096;

/**
 * GNU `cp --reflink=always`, which fails rather than copy where the drive cannot share blocks. It
 * keeps nanosecond mtimes, which the checkout cache needs to trust its clones.
 */
export const makeReflinkCloner = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  return Effect.fn("ReflinkCloner.clone")(function* (source: string, destination: string) {
    const failure = (cause?: unknown) =>
      new CheckoutCloner.CheckoutCloneError({ source, destination, cause });
    const isLink = Option.isSome(yield* Effect.option(fileSystem.readLink(destination)));
    const exists = isLink || (yield* fileSystem.exists(destination).pipe(Effect.mapError(failure)));
    if (exists) {
      return yield* failure(new Error("the destination already exists"));
    }
    yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(
          "cp",
          [
            "--reflink=always",
            "-R",
            "-P",
            "--preserve=mode,timestamps",
            "-T",
            "--",
            source,
            destination,
          ],
          { stdin: "ignore", stdout: "ignore", stderr: "pipe" },
        ),
      );
      const [stderr, exitCode] = yield* Effect.all(
        [
          child.stderr.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (text, chunk) =>
                text.length >= MAX_STDERR_CHARS ? text : (text + chunk).slice(0, MAX_STDERR_CHARS),
            ),
          ),
          child.exitCode,
        ],
        { concurrency: 2 },
      );
      if (exitCode !== 0) {
        return yield* failure(new Error(stderr.trim() || `cp exited with code ${exitCode}`));
      }
    }).pipe(
      Effect.scoped,
      Effect.mapError((error) => (error._tag === "CheckoutCloneError" ? error : failure(error))),
      // cp leaves the folders and symlinks it made before a clone failed.
      Effect.onError(() =>
        fileSystem.remove(destination, { recursive: true, force: true }).pipe(Effect.ignore),
      ),
    );
  });
});

/** Linux gets `cp --reflink` plus `git-worktree-add` lookup; other platforms keep upstream's cloner. */
export const layer = Layer.unwrap(
  Effect.map(HostProcess.Platform, (platform) =>
    platform === "linux"
      ? Layer.merge(
          Layer.effect(CheckoutCloner.CheckoutCloner, makeReflinkCloner),
          Layer.succeed(WorktreeDeduperCommand, "git-worktree-add"),
        )
      : CheckoutCloner.layer,
  ),
);
