import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { parseLoopbackHttpUpstream, WEB_VSCODE_PATH } from "./proxyPolicy.ts";

const DEFAULT_CODE_SERVER_BIN = "code-server";
const READY_TIMEOUT_MS = 30_000;
const READY_POLL_INTERVAL_MS = 100;
const READY_PROBE_TIMEOUT_MS = 1_000;

export interface BuiltinProxyStatus {
  readonly webVscodeAvailable: boolean;
  readonly webVscodePath: typeof WEB_VSCODE_PATH;
}

export class CodeServerNotInstalledError extends Schema.TaggedError<
  CodeServerNotInstalledError,
  { readonly brand: unique symbol }
>()("CodeServerNotInstalledError", { binary: Schema.String }) {
  override get message(): string {
    return `Could not find "${this.binary}" on PATH. Install code-server, or set T3CODE_WEB_VSCODE_BIN or T3CODE_WEB_VSCODE_UPSTREAM.`;
  }
}

export class CodeServerUpstreamInvalidError extends Schema.TaggedError<
  CodeServerUpstreamInvalidError,
  { readonly brand: unique symbol }
>()("CodeServerUpstreamInvalidError", { raw: Schema.String }) {
  override get message(): string {
    return "T3CODE_WEB_VSCODE_UPSTREAM must be a loopback http:// URL without credentials or query parameters.";
  }
}

export class CodeServerStartError extends Schema.TaggedError<
  CodeServerStartError,
  { readonly brand: unique symbol }
>()("CodeServerStartError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export type CodeServerError =
  | CodeServerNotInstalledError
  | CodeServerUpstreamInvalidError
  | CodeServerStartError;

export interface CodeServerManagerShape {
  readonly status: Effect.Effect<BuiltinProxyStatus>;
  readonly ensureUpstreamBaseUrl: Effect.Effect<string, CodeServerError>;
}

export class CodeServerManager extends Context.Service<CodeServerManager, CodeServerManagerShape>()(
  "t3/fork/builtinProxy/CodeServerManager",
) {}

interface ManagedCodeServer {
  readonly origin: string;
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly scope: Scope.Closeable;
  readonly exited: Deferred.Deferred<void>;
}

export interface MakeCodeServerManagerOptions {
  readonly readyTimeoutMs?: number;
  readonly readyPollIntervalMs?: number;
}

const configuredBinary = (env: NodeJS.ProcessEnv): string => {
  const configured = env.T3CODE_WEB_VSCODE_BIN?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_CODE_SERVER_BIN;
};

const drainOutput = (child: ChildProcessSpawner.ChildProcessHandle) =>
  child.all.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((line) => line.trim()),
    Stream.filter((line) => line.length > 0),
    Stream.runForEach((line) =>
      Effect.logDebug("Managed code-server output", { pid: Number(child.pid), output: line }),
    ),
    Effect.ignoreCause,
  );

const probeCodeServerReady = Effect.fn("CodeServerManager.probeReady")(function* (
  httpClient: HttpClient.HttpClient,
  origin: string,
  pollIntervalMs: number,
  timeoutMs: number,
): Effect.fn.Return<void, CodeServerStartError> {
  const probeUrl = `${origin}/healthz`;
  const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
  while (true) {
    const response = yield* httpClient.execute(HttpClientRequest.get(probeUrl)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.flatMap((res) =>
        res.text.pipe(
          Effect.orElseSucceed(() => ""),
          Effect.as(res.status),
        ),
      ),
      Effect.scoped,
      Effect.timeoutOption(Duration.millis(READY_PROBE_TIMEOUT_MS)),
      Effect.orElseSucceed(() => Option.none<number>()),
    );
    if (Option.isSome(response) && response.value < 500) {
      return;
    }
    if ((yield* Clock.currentTimeMillis) >= deadline) {
      return yield* new CodeServerStartError({
        message: `code-server did not become ready within ${timeoutMs} ms.`,
      });
    }
    yield* Effect.sleep(Duration.millis(pollIntervalMs));
  }
});

const make = Effect.fn("CodeServerManager.make")(function* (
  options: MakeCodeServerManagerOptions = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const httpClient = yield* HttpClient.HttpClient;
  const serviceScope = yield* Effect.scope;
  const startLock = yield* Semaphore.make(1);
  const runningRef = yield* Ref.make<ManagedCodeServer | null>(null);

  const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const readyPollIntervalMs = options.readyPollIntervalMs ?? READY_POLL_INTERVAL_MS;

  const resolveBinary = (binary: string, env: NodeJS.ProcessEnv) =>
    resolveCommandPath(binary, { env }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const status: CodeServerManagerShape["status"] = Effect.gen(function* () {
    const env = yield* HostProcess.Environment;
    const upstream = parseLoopbackHttpUpstream(env.T3CODE_WEB_VSCODE_UPSTREAM);
    if (upstream._tag === "Valid") {
      return { webVscodeAvailable: true, webVscodePath: WEB_VSCODE_PATH };
    }
    if (upstream._tag === "Invalid") {
      return { webVscodeAvailable: false, webVscodePath: WEB_VSCODE_PATH };
    }
    const resolved = yield* resolveBinary(configuredBinary(env), env);
    return {
      webVscodeAvailable: resolved !== null,
      webVscodePath: WEB_VSCODE_PATH,
    };
  });

  const spawnManaged = Effect.fn("CodeServerManager.spawnManaged")(function* (
    env: NodeJS.ProcessEnv,
  ): Effect.fn.Return<ManagedCodeServer, CodeServerError> {
    const binary = configuredBinary(env);
    const resolvedBin = yield* resolveBinary(binary, env);
    if (resolvedBin === null) {
      return yield* new CodeServerNotInstalledError({ binary });
    }
    const port = yield* net.reserveLoopbackPort("127.0.0.1").pipe(
      Effect.mapError(
        (cause) =>
          new CodeServerStartError({
            message: "Failed to reserve a loopback port for code-server.",
            cause,
          }),
      ),
    );
    const origin = `http://127.0.0.1:${port}`;
    const args = ["--auth", "none", "--disable-telemetry", "--bind-addr", `127.0.0.1:${port}`];
    const spawnCommand = yield* resolveSpawnCommand(resolvedBin, args, {
      env,
      extendEnv: false,
    });
    const childScope = yield* Scope.fork(serviceScope, "sequential");
    return yield* Effect.gen(function* () {
      const child = yield* spawner
        .spawn(
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            env,
            extendEnv: false,
            shell: spawnCommand.shell,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            detached: false,
            forceKillAfter: "3 seconds",
          }),
        )
        .pipe(
          Effect.provideService(Scope.Scope, childScope),
          Effect.catchReason("PlatformError", "NotFound", () =>
            Effect.fail(new CodeServerNotInstalledError({ binary })),
          ),
          Effect.catchReason("PlatformError", "PermissionDenied", () =>
            Effect.fail(new CodeServerNotInstalledError({ binary })),
          ),
          Effect.mapError((cause) =>
            cause._tag === "CodeServerNotInstalledError"
              ? cause
              : new CodeServerStartError({
                  message: "Failed to start code-server.",
                  cause,
                }),
          ),
        );
      yield* Effect.forkIn(drainOutput(child), childScope);
      const exited = yield* Deferred.make<void>();
      const earlyExit = child.exitCode.pipe(
        Effect.result,
        Effect.flatMap((exit) =>
          Deferred.succeed(exited, undefined).pipe(
            Effect.andThen(
              Effect.fail(
                new CodeServerStartError({
                  message:
                    exit._tag === "Success"
                      ? `code-server exited early with status ${exit.success}.`
                      : "code-server exited before becoming ready.",
                }),
              ),
            ),
          ),
        ),
      );
      yield* Effect.raceFirst(
        probeCodeServerReady(httpClient, origin, readyPollIntervalMs, readyTimeoutMs),
        earlyExit,
      );
      const managed: ManagedCodeServer = { origin, child, scope: childScope, exited };
      yield* Ref.set(runningRef, managed);
      yield* Effect.forkIn(
        child.exitCode.pipe(
          Effect.result,
          Effect.andThen(Deferred.succeed(exited, undefined)),
          Effect.andThen(
            Ref.update(runningRef, (current) =>
              current?.child.pid === child.pid ? null : current,
            ),
          ),
          Effect.andThen(Scope.close(childScope, Exit.void).pipe(Effect.ignore)),
          Effect.ignoreCause,
        ),
        serviceScope,
      );
      yield* Effect.logInfo("Started managed code-server", { pid: Number(child.pid), port });
      return managed;
    }).pipe(Effect.onError(() => Scope.close(childScope, Exit.void).pipe(Effect.ignore)));
  });

  const ensureUpstreamBaseUrl: CodeServerManagerShape["ensureUpstreamBaseUrl"] = Effect.gen(
    function* () {
      const env = yield* HostProcess.Environment;
      const upstream = parseLoopbackHttpUpstream(env.T3CODE_WEB_VSCODE_UPSTREAM);
      if (upstream._tag === "Valid") {
        return upstream.baseUrl;
      }
      if (upstream._tag === "Invalid") {
        yield* Effect.logWarning("Ignoring invalid T3CODE_WEB_VSCODE_UPSTREAM.", {
          upstream: upstream.raw,
        });
        return yield* new CodeServerUpstreamInvalidError({ raw: upstream.raw });
      }
      return yield* startLock.withPermit(
        Effect.gen(function* () {
          const current = yield* Ref.get(runningRef);
          if (current !== null) {
            const done = yield* Deferred.isDone(current.exited);
            const stillRunning = done
              ? false
              : yield* current.child.isRunning.pipe(Effect.orElseSucceed(() => false));
            if (stillRunning) {
              return current.origin;
            }
            yield* Ref.set(runningRef, null);
            yield* Scope.close(current.scope, Exit.void).pipe(Effect.ignore);
          }
          const started = yield* spawnManaged(env);
          return started.origin;
        }),
      );
    },
  );

  yield* Effect.addFinalizer(() => Ref.set(runningRef, null));

  return CodeServerManager.of({ status, ensureUpstreamBaseUrl });
});

export const layer = Layer.effect(CodeServerManager, make());

export const layerWithOptions = (options: MakeCodeServerManagerOptions) =>
  Layer.effect(CodeServerManager, make(options));
