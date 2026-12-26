// oxlint-disable effecttsgo/node-builtin-import -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { make } from "../process/agentScope.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "../process/providerProcesses.ts";
import { readAgentScopeMemoryPolicy } from "./agentScopeMemoryLimits.ts";

const KiB = 1024;
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const TiB = 1024 ** 4;

interface LogEntry {
  readonly logLevel: string;
  readonly message: ReadonlyArray<unknown>;
}

const collectLogs = () => {
  const logs: Array<LogEntry> = [];
  const layer = Logger.layer(
    [
      Logger.make(({ logLevel, message }) => {
        logs.push({
          logLevel: String(logLevel),
          message: Array.isArray(message) ? message : [message],
        });
      }),
    ],
    { mergeWithExisting: false },
  );
  return { logs, layer };
};

const runOutput = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const withMemoryEnv = <A, E>(
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly swapKb?: number;
    readonly failProbeUntilSliceUpdated?: boolean;
  },
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly bin: string;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    readonly logs: ReadonlyArray<LogEntry>;
    readonly memory: { total: number; swapKb: number };
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-memory-limits-"));
    const bin = NodePath.join(tmp, "bin");
    const runtimeDir = NodePath.join(tmp, "runtime");
    NodeFS.mkdirSync(bin);
    NodeFS.mkdirSync(runtimeDir);
    for (const name of ["systemd-run", "systemctl", "agent", "sh"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }

    const memory = { total: 16 * GiB, swapKb: options.swapKb ?? 2 * 1024 ** 2 };
    const calls: Array<ReadonlyArray<string>> = [];
    const { logs, layer: loggerLayer } = collectLogs();
    let sliceUpdated = false;

    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ args }) =>
        Effect.sync(() => {
          calls.push(args);
          const [, verb, , slice] = args;
          if (verb === "--scope" && options.failProbeUntilSliceUpdated === true && !sliceUpdated) {
            return runOutput("", 1);
          }
          if (verb === "set-property" && slice === "app-t3code-agents.slice") {
            sliceUpdated = true;
            return runOutput("");
          }
          if (verb === "show") {
            return runOutput("LoadState=not-found\nActiveState=inactive\nResult=success\n");
          }
          return runOutput("");
        }),
    });

    const fileSystem = yield* FileSystem.FileSystem;
    const scope = yield* make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, {
        hasOtherLiveOwner: false,
      }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.TotalMemoryBytes, () => memory.total),
      Effect.provideService(HostProcess.Environment, {
        PATH: bin,
        XDG_RUNTIME_DIR: runtimeDir,
        ...options.env,
      }),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        readFileString: (filePath, encoding) =>
          filePath === "/proc/meminfo"
            ? Effect.sync(() => `MemTotal:       16384 kB\nSwapTotal:      ${memory.swapKb} kB\n`)
            : fileSystem.readFileString(filePath, encoding),
      }),
      Effect.provide(loggerLayer),
    );
    if (scope.supportsBashLimits !== undefined) {
      yield* scope.supportsBashLimits;
    }

    return yield* body({ scope, bin, calls, logs, memory }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tmp, { recursive: true, force: true }))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-memory-limits-cfg-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

const sliceMemoryCalls = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls
    .filter(([, verb, , slice]) => verb === "set-property" && slice === "app-t3code-agents.slice")
    .map((args) => args.slice(4));

describe("fork/agentScopeMemoryLimits", () => {
  const defaultWithSwap = { high: 10 * GiB, max: 12 * GiB };
  const defaultNoSwap = { high: "infinity", max: 16 * GiB };

  it.effect.each([
    { raw: "8G", expectedMax: 8 * GiB, expectedHigh: 8 * GiB },
    { raw: " 10.5GiB ", expectedMax: Math.floor(10.5 * GiB), expectedHigh: 10 * GiB },
    { raw: "14gi", expectedMax: 14 * GiB, expectedHigh: 10 * GiB },
    { raw: "512M", expectedMax: 512 * MiB, expectedHigh: 512 * MiB },
    { raw: "4096K", expectedMax: 4096 * KiB, expectedHigh: 4096 * KiB },
    { raw: "1T", expectedMax: TiB, expectedHigh: 10 * GiB },
    { raw: "1073741824", expectedMax: GiB, expectedHigh: GiB },
    { raw: "1073741824B", expectedMax: GiB, expectedHigh: GiB },
    { raw: "50%", expectedMax: 8 * GiB, expectedHigh: 8 * GiB },
    { raw: "62.5%", expectedMax: 10 * GiB, expectedHigh: 10 * GiB },
    { raw: "100%", expectedMax: 16 * GiB, expectedHigh: 10 * GiB },
    { raw: "INFINITY", expectedMax: "infinity" as const, expectedHigh: 10 * GiB },
  ])(
    "parses T3CODE_AGENT_SLICE_MEMORY_MAX=$raw and clamps numeric MemoryHigh",
    ({ raw, expectedMax, expectedHigh }) => {
      const { logs, layer } = collectLogs();
      return readAgentScopeMemoryPolicy({ T3CODE_AGENT_SLICE_MEMORY_MAX: raw }).pipe(
        Effect.tap((policy) =>
          Effect.sync(() => {
            expect(policy.resolveSliceLimits(defaultWithSwap, 16 * GiB)).toEqual({
              high: expectedHigh,
              max: expectedMax,
            });
            expect(policy.resolveSliceLimits(defaultNoSwap, 20 * GiB).high).toBe("infinity");
            expect(logs.filter((entry) => entry.logLevel === "Warn")).toEqual([]);
          }),
        ),
        Effect.provide(layer),
      );
    },
  );

  it.effect.each([
    "0",
    "0G",
    "0%",
    "-4G",
    "101%",
    "16GB",
    "1.5B",
    "0.0001K",
    "99999999999999999999",
    "abc",
    "8G --property=TasksMax=infinity",
  ])(
    "warns with >0-100% guidance and falls back safely on invalid override %s while honoring sibling var",
    (badValue) => {
      const { logs, layer } = collectLogs();
      return readAgentScopeMemoryPolicy({
        T3CODE_AGENT_SLICE_MEMORY_MAX: badValue,
        T3CODE_AGENT_SCOPE_MEMORY_MAX: "infinity",
      }).pipe(
        Effect.tap((policy) =>
          Effect.sync(() => {
            expect(policy.resolveSliceLimits(defaultNoSwap, 16 * GiB)).toEqual(defaultNoSwap);
            expect(policy.scopeProperties(16 * GiB)).toEqual(["--property=MemoryMax=infinity"]);
            const warnings = logs.filter((entry) => entry.logLevel === "Warn");
            expect(warnings).toHaveLength(1);
            expect(String(warnings[0]!.message[0])).toContain(">0-100%");
          }),
        ),
        Effect.provide(layer),
      );
    },
  );

  it.effect(
    "keeps the default slice limits and omits the per-scope memory cap when both overrides are blank",
    () =>
      withMemoryEnv(
        {
          env: {
            T3CODE_AGENT_SLICE_MEMORY_MAX: "   ",
            T3CODE_AGENT_SCOPE_MEMORY_MAX: "",
          },
        },
        ({ scope, calls, logs }) =>
          Effect.gen(function* () {
            const launch = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "claude",
              threadId: "a",
            });
            expect(sliceMemoryCalls(calls)).toEqual([
              [`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`],
            ]);
            expect(launch.args.some((arg) => arg.startsWith("--property=MemoryMax="))).toBe(false);
            expect(logs.filter((entry) => entry.logLevel === "Warn")).toEqual([]);
          }),
      ),
  );

  it.effect(
    "applies slice and scope overrides, ignores child env overrides, and tracks live RAM resizes",
    () =>
      withMemoryEnv(
        {
          swapKb: 0,
          env: {
            T3CODE_AGENT_SLICE_MEMORY_MAX: "75%",
            T3CODE_AGENT_SCOPE_MEMORY_MAX: "25%",
          },
        },
        ({ scope, bin, calls, logs, memory }) =>
          Effect.gen(function* () {
            const startupLog = logs.find((entry) => entry.message.includes("Agent scopes are on"));
            expect(startupLog?.message).toContainEqual(
              expect.objectContaining({
                high: "infinity",
                max: 12 * GiB,
                scopeMemoryMax: 4 * GiB,
              }),
            );
            const owned = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "claude",
              threadId: "a",
              env: {
                PATH: bin,
                T3CODE_AGENT_SCOPE_MEMORY_MAX: "infinity",
                T3CODE_AGENT_SLICE_MEMORY_MAX: "infinity",
              },
            });
            const shared = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "codex",
              threadId: "b",
              shared: true,
            });
            for (const launch of [owned, shared]) {
              expect(launch.args).toContain(`--property=MemoryMax=${4 * GiB}`);
            }
            expect(sliceMemoryCalls(calls)).toEqual([
              ["MemoryHigh=infinity", `MemoryMax=${12 * GiB}`],
            ]);

            memory.total = 32 * GiB;
            const resized = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "claude",
              threadId: "a",
            });
            expect(sliceMemoryCalls(calls)).toEqual([
              ["MemoryHigh=infinity", `MemoryMax=${12 * GiB}`],
              ["MemoryHigh=infinity", `MemoryMax=${24 * GiB}`],
            ]);
            expect(resized.args).toContain(`--property=MemoryMax=${8 * GiB}`);
          }),
      ),
  );

  it.effect("preserves another server's slice override until that server exits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const env = { XDG_RUNTIME_DIR: yield* fs.makeTempDirectoryScoped() };
      yield* withMemoryEnv({ env: { ...env, T3CODE_AGENT_SLICE_MEMORY_MAX: "8G" } }, ({ calls }) =>
        Effect.gen(function* () {
          expect(sliceMemoryCalls(calls)).toEqual([
            [`MemoryHigh=${8 * GiB}`, `MemoryMax=${8 * GiB}`],
          ]);
          yield* withMemoryEnv({ env }, ({ scope, calls, memory }) =>
            Effect.gen(function* () {
              memory.total = 32 * GiB;
              yield* scope.wrap({ command: "agent", args: [], name: "claude" });
              expect(sliceMemoryCalls(calls)).toEqual([]);
            }),
          );
        }),
      );
      yield* withMemoryEnv({ env }, ({ calls }) =>
        Effect.sync(() => {
          expect(sliceMemoryCalls(calls)).toEqual([
            [`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`],
          ]);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "recovers startup probe from a low cap even when unset and continues tracking RAM grow/shrink",
    () =>
      withMemoryEnv(
        {
          swapKb: 0,
          failProbeUntilSliceUpdated: true,
        },
        ({ scope, calls, memory }) =>
          Effect.gen(function* () {
            const launch = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "claude",
              threadId: "a",
            });
            expect(launch.unit).toBeDefined();
            expect(sliceMemoryCalls(calls)).toEqual([
              ["MemoryHigh=infinity", `MemoryMax=${12 * GiB}`],
            ]);

            memory.total = 32 * GiB;
            yield* scope.wrap({ command: "agent", args: [], name: "claude", threadId: "a" });
            memory.total = 16 * GiB;
            yield* scope.wrap({ command: "agent", args: [], name: "claude", threadId: "a" });
            expect(sliceMemoryCalls(calls)).toEqual([
              ["MemoryHigh=infinity", `MemoryMax=${12 * GiB}`],
              ["MemoryHigh=infinity", `MemoryMax=${28 * GiB}`],
              ["MemoryHigh=infinity", `MemoryMax=${12 * GiB}`],
            ]);
          }),
      ),
  );
});
