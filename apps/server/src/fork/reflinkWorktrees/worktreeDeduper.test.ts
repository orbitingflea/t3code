// @effect-diagnostics nodeBuiltinImport:off - Fixtures create temporary fake binaries and git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../../config.ts";
import * as CheckoutCloner from "../../vcs/CheckoutCloner.ts";
import { makeGitVcsDriverCore } from "../../vcs/GitVcsDriverCore.ts";
import { CHECKOUT_CACHE_FOLDER, homeKey, inRootCacheDir } from "./checkoutCacheSites.ts";
import { WorktreeDeduperCommand } from "./worktreeDeduper.ts";

const layerTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-worktree-deduper-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const copyClone = (source: string, destination: string) =>
  Effect.try({
    try: () => void NodeChildProcess.execFileSync("cp", ["-a", source, destination]),
    catch: (cause) => new CheckoutCloner.CheckoutCloneError({ source, destination, cause }),
  });

const sh = (cwd: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8", env }).trim();

const writeFakeDeduper = (binDir: string, commandName: string, logPath: string, exitCode = 0) => {
  NodeFS.mkdirSync(binDir, { recursive: true });
  const scriptPath = NodePath.join(binDir, commandName);
  NodeFS.writeFileSync(
    scriptPath,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}`,
      exitCode === 0 ? "exit 0" : `echo "dedupe boom" >&2; exit ${exitCode}`,
    ].join("\n"),
    { mode: 0o755 },
  );
  return scriptPath;
};

let testId = 0;

const setupFixture = (options: {
  readonly withTool: boolean;
  readonly exitCode?: number;
  readonly platform?: NodeJS.Platform;
}) =>
  Effect.gen(function* () {
    const commandName = `t3-test-worktree-deduper-${process.pid}-${++testId}`;
    const fileSystem = yield* FileSystem.FileSystem;
    const root = NodeFS.realpathSync(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-deduper-" }),
    );
    const binDir = NodePath.join(root, "bin");
    const logPath = NodePath.join(root, "deduper.log");
    const repo = NodePath.join(root, "repo");
    const worktreesRoot = NodePath.join(root, "worktrees");
    NodeFS.mkdirSync(repo, { recursive: true });
    NodeFS.mkdirSync(worktreesRoot, { recursive: true });

    const hostEnv = yield* HostProcess.Environment;
    const basePath = hostEnv.PATH ?? "";
    const env: NodeJS.ProcessEnv = {
      ...hostEnv,
      PATH: options.withTool ? `${binDir}${NodePath.delimiter}${basePath}` : basePath,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    if (options.withTool) {
      writeFakeDeduper(binDir, commandName, logPath, options.exitCode ?? 0);
    }

    const cacheCleared = yield* Deferred.make<void>();
    const dedupeDone = yield* Deferred.make<void>();
    const spawned: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
    const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawner = ChildProcessSpawner.make((command) => {
      const isDeduper =
        ChildProcess.isStandardCommand(command) && command.command.endsWith(commandName);
      if (ChildProcess.isStandardCommand(command)) {
        spawned.push({ command: command.command, args: command.args.map(String) });
      }
      return delegate
        .spawn(command)
        .pipe(
          Effect.tap((handle) =>
            isDeduper
              ? Effect.forkDetach(
                  handle.exitCode.pipe(
                    Effect.ensuring(Deferred.succeed(dedupeDone, undefined)),
                    Effect.ignore,
                  ),
                )
              : Effect.void,
          ),
        );
    });

    sh(repo, ["init", "-q", "-b", "main"], env);
    sh(repo, ["config", "user.name", "Test"], env);
    sh(repo, ["config", "user.email", "test@test.com"], env);
    NodeFS.writeFileSync(NodePath.join(repo, "README.md"), "# test\n");
    sh(repo, ["add", "."], env);
    sh(repo, ["commit", "-qm", "initial"], env);

    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const cacheDir = inRootCacheDir(
      worktreesRoot,
      homeKey(NodeFS.realpathSync(config.stateDir)),
      path,
    );
    const wrappedFileSystem: FileSystem.FileSystem = {
      ...fileSystem,
      rename: (from, to) =>
        fileSystem
          .rename(from, to)
          .pipe(
            Effect.tap(() =>
              from === cacheDir ? Deferred.succeed(cacheCleared, undefined) : Effect.void,
            ),
          ),
    };

    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(CheckoutCloner.CheckoutCloner, copyClone),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, wrappedFileSystem),
        Effect.provideService(WorktreeDeduperCommand, commandName),
        Effect.provideService(HostProcess.Environment, env),
        Effect.provideService(HostProcess.Platform, options.platform ?? "linux"),
      );

    const driver = yield* provide(makeGitVcsDriverCore());

    const create = (name: string, fastCheckout = true) => {
      const target = NodePath.join(worktreesRoot, name);
      return provide(
        driver.createWorktree(
          { cwd: repo, refName: "main", newRefName: `feat/${name}`, path: target },
          { fastCheckout, worktreesDirectory: worktreesRoot },
        ),
      ).pipe(Effect.as(target));
    };

    const readLog = () =>
      NodeFS.existsSync(logPath)
        ? NodeFS.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean)
        : [];

    return {
      commandName,
      basePath,
      env,
      binDir,
      logPath,
      worktreesRoot,
      cacheDir,
      driver,
      provide,
      create,
      readLog,
      spawned,
      waitForDedupe: Deferred.await(dedupeDone),
      waitForCacheCleared: Deferred.await(cacheCleared),
    };
  });

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "git-worktree-add integration",
  () => {
    it.layer(layerTest)((it) => {
      it.effect(
        "schedules git-worktree-add --dedupe-only on Linux when installed and skips the checkout cache",
        () =>
          Effect.gen(function* () {
            const fixture = yield* setupFixture({ withTool: true });
            yield* fixture.provide(
              fixture.driver.applyWorktreeCheckoutSettings({
                enabled: true,
                current: fixture.worktreesRoot,
              }),
            );

            const wt = yield* fixture.create("one");
            yield* fixture.waitForDedupe;
            assert.isTrue(NodeFS.existsSync(NodePath.join(wt, "README.md")));
            assert.deepEqual(fixture.readLog(), [`--dedupe-only ${wt}`]);
            assert.isFalse(
              NodeFS.existsSync(NodePath.join(fixture.worktreesRoot, CHECKOUT_CACHE_FOLDER)),
            );
          }),
      );

      it.effect(
        "falls back to the built-in checkout cache on Linux when git-worktree-add is not installed",
        () =>
          Effect.gen(function* () {
            const fixture = yield* setupFixture({ withTool: false });
            yield* fixture.provide(
              fixture.driver.applyWorktreeCheckoutSettings({
                enabled: true,
                current: fixture.worktreesRoot,
              }),
            );

            const wt = yield* fixture.create("fallback");
            assert.isTrue(NodeFS.existsSync(NodePath.join(wt, "README.md")));
            assert.deepEqual(fixture.readLog(), []);
            assert.isTrue(
              fixture.spawned.every((entry) => !entry.command.endsWith(fixture.commandName)),
            );
          }),
      );

      it.effect("still succeeds when git-worktree-add exits non-zero", () =>
        Effect.gen(function* () {
          const fixture = yield* setupFixture({ withTool: true, exitCode: 1 });
          yield* fixture.provide(
            fixture.driver.applyWorktreeCheckoutSettings({
              enabled: true,
              current: fixture.worktreesRoot,
            }),
          );

          const wt = yield* fixture.create("non-zero");
          yield* fixture.waitForDedupe;
          assert.isTrue(NodeFS.existsSync(NodePath.join(wt, "README.md")));
          assert.deepEqual(fixture.readLog(), [`--dedupe-only ${wt}`]);
        }),
      );

      it.effect("skips git-worktree-add when fastCheckout is disabled", () =>
        Effect.gen(function* () {
          const fixture = yield* setupFixture({ withTool: true });
          yield* fixture.provide(
            fixture.driver.applyWorktreeCheckoutSettings({
              enabled: false,
              current: fixture.worktreesRoot,
            }),
          );

          const wt = yield* fixture.create("disabled", false);
          assert.isTrue(NodeFS.existsSync(NodePath.join(wt, "README.md")));
          assert.deepEqual(fixture.readLog(), []);
        }),
      );

      it.effect(
        "clears a prior checkout cache once git-worktree-add becomes available on PATH",
        () =>
          Effect.gen(function* () {
            const fixture = yield* setupFixture({ withTool: false });
            yield* fixture.provide(
              fixture.driver.applyWorktreeCheckoutSettings({
                enabled: true,
                current: fixture.worktreesRoot,
              }),
            );
            // Probe and record the cache folder while git-worktree-add is absent.
            yield* fixture.create("before-install");
            NodeFS.mkdirSync(fixture.cacheDir, { recursive: true });
            NodeFS.writeFileSync(NodePath.join(fixture.cacheDir, "marker"), "old");

            // Install git-worktree-add into the live PATH without recreating the driver.
            writeFakeDeduper(fixture.binDir, fixture.commandName, fixture.logPath, 0);
            fixture.env.PATH = `${fixture.binDir}${NodePath.delimiter}${fixture.basePath}`;

            const wt = yield* fixture.create("after-install");
            yield* fixture.waitForDedupe;
            yield* fixture.waitForCacheCleared;
            assert.deepEqual(fixture.readLog(), [`--dedupe-only ${wt}`]);
            assert.isFalse(NodeFS.existsSync(NodePath.join(fixture.cacheDir, "marker")));
          }),
      );

      it.effect("does not invoke git-worktree-add on macOS", () =>
        Effect.gen(function* () {
          const fixture = yield* setupFixture({ withTool: true, platform: "darwin" });
          yield* fixture.provide(
            fixture.driver.applyWorktreeCheckoutSettings({
              enabled: true,
              current: fixture.worktreesRoot,
            }),
          );

          const wt = yield* fixture.create("macos");
          assert.isTrue(NodeFS.existsSync(NodePath.join(wt, "README.md")));
          assert.deepEqual(fixture.readLog(), []);
        }),
      );
    });
  },
);
