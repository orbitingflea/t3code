import * as NodeModule from "node:module";
import * as NodeURL from "node:url";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessLauncher from "../process/ProcessLauncher.ts";

const BIN_ENTRYPOINT_PATH = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));

interface HelperProcess {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  disconnect(): void;
  kill(signal?: NodeJS.Signals): boolean;
  once(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  off(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
}

interface ChildProcessModule {
  spawn(
    command: string,
    args: ReadonlyArray<string>,
    ...rest: ReadonlyArray<unknown>
  ): HelperProcess;
}

const captureFirstHelper = Effect.gen(function* () {
  const childProcess = NodeModule.createRequire(import.meta.url)(
    "node:child_process",
  ) as ChildProcessModule;
  const originalSpawn = childProcess.spawn;
  let helper: HelperProcess | undefined;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      childProcess.spawn = (command, args, ...rest) => {
        const spawned = originalSpawn(command, args, ...rest);
        if (helper === undefined) {
          helper = spawned;
        }
        return spawned;
      };
      NodeModule.syncBuiltinESMExports();
    }),
    () =>
      Effect.sync(() => {
        childProcess.spawn = originalSpawn;
        NodeModule.syncBuiltinESMExports();
      }),
  );
  return {
    get: () => helper,
  };
});

const killProcessGroupQuietly = (pid: number | undefined) => {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};

const awaitHelperExit = (helper: HelperProcess) =>
  Effect.callback<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>(
    (resume) => {
      if (helper.exitCode !== null || helper.signalCode !== null) {
        resume(Effect.succeed({ code: helper.exitCode, signal: helper.signalCode }));
        return;
      }
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        resume(Effect.succeed({ code, signal }));
      };
      helper.once("exit", onExit);
      return Effect.sync(() => {
        helper.off("exit", onExit);
      });
    },
  );

const readProcState = (pid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stat = yield* fs.readFileString(`/proc/${pid}/stat`).pipe(Effect.option);
    if (Option.isNone(stat)) return "gone";
    return stat.value.slice(stat.value.lastIndexOf(")") + 2).split(" ")[0] ?? "gone";
  });

const assertProcessAliveWithoutSigkill = (pid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const status = yield* fs.readFileString(`/proc/${pid}/status`);
    const stat = yield* fs.readFileString(`/proc/${pid}/stat`);
    const [state, , , , , , flags] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const pending = ["SigPnd", "ShdPnd"].map((name) =>
      BigInt(`0x${new RegExp(`^${name}:\\s*(\\w+)`, "m").exec(status)?.[1]}`),
    );

    expect(state).not.toMatch(/^[ZX]$/);
    expect(Number(flags) & 0x4).toBe(0);
    expect(pending.map((mask) => mask & 0x100n)).toEqual([0n, 0n]);
  });

const makeBinLauncherProxyLayer = () =>
  NodeChildProcessSpawner.layerProxyProcess({
    executable: process.execPath,
    args: [BIN_ENTRYPOINT_PATH, "__process-launcher"],
  });

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "Linux child-process proxy handle.unref lifecycle",
  () => {
    it.live(
      "exits the proxy worker after Proxy.close when an unreferenced command is still running",
      () =>
        Effect.gen(function* () {
          const captured = yield* captureFirstHelper;
          const layerScope = yield* Scope.make();
          const context = yield* Layer.buildWithScope(ProcessLauncher.layerServer, layerScope);
          const spawner = Context.get(context, ChildProcessSpawner.ChildProcessSpawner);
          const helper = captured.get();
          if (helper === undefined) return expect.fail("the proxy worker was not started");

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (helper.exitCode === null && helper.signalCode === null) {
                try {
                  helper.kill("SIGKILL");
                } catch {}
              }
            }),
          );

          const pid = yield* spawner
            .spawn(
              ChildProcess.make("sleep", ["600"], {
                detached: true,
                stdin: "ignore",
                stdout: "ignore",
                stderr: "ignore",
              }),
            )
            .pipe(
              Effect.tap((handle) => handle.unref),
              Effect.map((handle) => Number(handle.pid)),
              Effect.scoped,
            );
          yield* Effect.addFinalizer(() => Effect.sync(() => killProcessGroupQuietly(pid)));

          yield* Scope.close(layerScope, Exit.void);

          const exit = yield* awaitHelperExit(helper).pipe(Effect.timeoutOption("2 seconds"));
          expect(Option.isSome(exit), "proxy worker stayed alive after disconnect").toBe(true);
          if (Option.isSome(exit)) {
            expect(exit.value).toEqual({ code: 0, signal: null });
          }

          yield* assertProcessAliveWithoutSigkill(pid);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live(
      "exits the bin __process-launcher worker after Proxy.close for a piped unreferenced command",
      () =>
        Effect.gen(function* () {
          const captured = yield* captureFirstHelper;
          const layerScope = yield* Scope.make();
          const context = yield* Layer.buildWithScope(makeBinLauncherProxyLayer(), layerScope);
          const spawner = Context.get(context, ChildProcessSpawner.ChildProcessSpawner);
          const helper = captured.get();
          if (helper === undefined) return expect.fail("the proxy worker was not started");

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (helper.exitCode === null && helper.signalCode === null) {
                try {
                  helper.kill("SIGKILL");
                } catch {}
              }
            }),
          );

          const pid = yield* spawner
            .spawn(
              ChildProcess.make("sh", ["-c", "printf .; exec >/dev/null 2>&1; exec sleep 600"], {
                detached: true,
                stdin: "ignore",
                stdout: "pipe",
                stderr: "ignore",
              }),
            )
            .pipe(
              Effect.tap((handle) =>
                Stream.runHead(handle.stdout).pipe(Effect.timeout("5 seconds")),
              ),
              Effect.tap((handle) => handle.unref),
              Effect.map((handle) => Number(handle.pid)),
              Effect.scoped,
            );
          yield* Effect.addFinalizer(() => Effect.sync(() => killProcessGroupQuietly(pid)));

          yield* Scope.close(layerScope, Exit.void);

          const exit = yield* awaitHelperExit(helper).pipe(Effect.timeoutOption("2 seconds"));
          expect(Option.isSome(exit), "proxy worker stayed alive after disconnect").toBe(true);
          if (Option.isSome(exit)) {
            expect(exit.value).toEqual({ code: 0, signal: null });
          }

          yield* assertProcessAliveWithoutSigkill(pid);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.live.each([
      {
        name: "default source worker",
        makeLayer: () => ProcessLauncher.layerServer,
      },
      {
        name: "bin __process-launcher worker",
        makeLayer: makeBinLauncherProxyLayer,
      },
    ])(
      "spares unreferenced commands and kills referenced/re-referenced commands on unexpected disconnect ($name)",
      (variant) =>
        Effect.gen(function* () {
          const captured = yield* captureFirstHelper;
          const context = yield* Layer.build(variant.makeLayer());
          const spawner = Context.get(context, ChildProcessSpawner.ChildProcessSpawner);
          const helper = captured.get();
          if (helper === undefined) return expect.fail("the proxy worker was not started");

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (helper.exitCode === null && helper.signalCode === null) {
                try {
                  helper.kill("SIGKILL");
                } catch {}
              }
            }),
          );

          const unreferencedPid = yield* spawner
            .spawn(
              ChildProcess.make("sleep", ["600"], {
                detached: true,
                stdin: "ignore",
                stdout: "ignore",
                stderr: "ignore",
              }),
            )
            .pipe(
              Effect.tap((handle) => handle.unref),
              Effect.map((handle) => Number(handle.pid)),
              Effect.scoped,
            );
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => killProcessGroupQuietly(unreferencedPid)),
          );

          const referencedHandle = yield* spawner.spawn(
            ChildProcess.make("sleep", ["600"], {
              detached: true,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          );
          const referencedPid = Number(referencedHandle.pid);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => killProcessGroupQuietly(referencedPid)),
          );

          const rereferencedHandle = yield* spawner.spawn(
            ChildProcess.make("sleep", ["600"], {
              detached: true,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          );
          const reref = yield* rereferencedHandle.unref;
          yield* reref;
          const rereferencedPid = Number(rereferencedHandle.pid);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => killProcessGroupQuietly(rereferencedPid)),
          );

          // Round-trip a trivial spawn so prior Unref/Ref messages are handled before disconnect.
          const probeCode = yield* spawner.exitCode(ChildProcess.make("true", []));
          expect(Number(probeCode)).toBe(0);

          // Disconnect without sending Close to simulate unexpected parent death.
          helper.disconnect();

          const exit = yield* awaitHelperExit(helper).pipe(Effect.timeoutOption("2 seconds"));
          expect(Option.isSome(exit), "proxy worker did not exit after unexpected disconnect").toBe(
            true,
          );
          if (Option.isSome(exit)) {
            expect(exit.value).toEqual({ code: 0, signal: null });
          }

          yield* assertProcessAliveWithoutSigkill(unreferencedPid);
          expect(["gone", "Z", "X"]).toContain(yield* readProcState(referencedPid));
          expect(["gone", "Z", "X"]).toContain(yield* readProcState(rereferencedPid));
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  },
);
