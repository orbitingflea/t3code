import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as CodeServerManager from "./CodeServerManager.ts";

const layerBase = Layer.mergeAll(NodeServices.layer, NetService.layer, FetchHttpClient.layer);

const writeFakeCodeServer = Effect.fn("CodeServerManagerTest.writeFakeCodeServer")(function* (
  options: {
    readonly exitImmediately?: number;
    readonly logFile?: string;
    readonly delayMs?: number;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fake-code-server-" });
  const scriptPath = path.join(dir, "fake-code-server.mjs");
  const script = `#!/usr/bin/env node
import * as http from "node:http";
import * as fs from "node:fs";

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(options.logFile ?? null)};
if (logFile) {
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, args }) + "\\n");
}
const exitCode = ${JSON.stringify(options.exitImmediately ?? null)};
if (exitCode !== null) {
  process.exit(exitCode);
}
const bindIndex = args.indexOf("--bind-addr");
const bindAddr = bindIndex >= 0 ? args[bindIndex + 1] : "127.0.0.1:0";
const [host, portStr] = bindAddr.split(":");
const port = Number(portStr);
const start = () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "alive", pid: process.pid }));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok:" + req.url + ":" + process.pid);
  });
  server.listen(port, host);
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  process.on("SIGINT", () => server.close(() => process.exit(0)));
};
const delayMs = ${JSON.stringify(options.delayMs ?? 0)};
if (delayMs > 0) setTimeout(start, delayMs);
else start();
`;
  yield* fs.writeFileString(scriptPath, script);
  yield* fs.chmod(scriptPath, 0o755);
  return { dir, scriptPath };
});

describe("CodeServerManager", () => {
  it.live("uses configured loopback T3CODE_WEB_VSCODE_UPSTREAM directly without spawning", () =>
    Effect.gen(function* () {
      const manager = yield* CodeServerManager.CodeServerManager;
      const env = { ...process.env, T3CODE_WEB_VSCODE_UPSTREAM: "http://127.0.0.1:18080/" };
      const status = yield* manager.status.pipe(
        Effect.provideService(HostProcess.Environment, env),
      );
      expect(status).toEqual({ webVscodeAvailable: true, webVscodePath: "/vscode/" });

      const baseUrl = yield* manager.ensureUpstreamBaseUrl.pipe(
        Effect.provideService(HostProcess.Environment, env),
      );
      expect(baseUrl).toBe("http://127.0.0.1:18080");
    }).pipe(Effect.provide(CodeServerManager.layer.pipe(Layer.provideMerge(layerBase)))),
  );

  it.live("rejects non-loopback T3CODE_WEB_VSCODE_UPSTREAM", () =>
    Effect.gen(function* () {
      const manager = yield* CodeServerManager.CodeServerManager;
      const env = { ...process.env, T3CODE_WEB_VSCODE_UPSTREAM: "http://example.com:8080" };
      const status = yield* manager.status.pipe(
        Effect.provideService(HostProcess.Environment, env),
      );
      expect(status).toEqual({ webVscodeAvailable: false, webVscodePath: "/vscode/" });

      const result = yield* manager.ensureUpstreamBaseUrl.pipe(
        Effect.provideService(HostProcess.Environment, env),
        Effect.result,
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("CodeServerUpstreamInvalidError");
      }
    }).pipe(Effect.provide(CodeServerManager.layer.pipe(Layer.provideMerge(layerBase)))),
  );

  it.live("reports unavailable when code-server is not installed", () =>
    Effect.gen(function* () {
      const manager = yield* CodeServerManager.CodeServerManager;
      const env = {
        ...process.env,
        T3CODE_WEB_VSCODE_UPSTREAM: "",
        T3CODE_WEB_VSCODE_BIN: "/nonexistent/path/to/code-server",
      };
      const status = yield* manager.status.pipe(
        Effect.provideService(HostProcess.Environment, env),
      );
      expect(status).toEqual({ webVscodeAvailable: false, webVscodePath: "/vscode/" });

      const result = yield* manager.ensureUpstreamBaseUrl.pipe(
        Effect.provideService(HostProcess.Environment, env),
        Effect.result,
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("CodeServerNotInstalledError");
      }
    }).pipe(Effect.provide(CodeServerManager.layer.pipe(Layer.provideMerge(layerBase)))),
  );

  it.live(
    "lazily spawns one shared code-server under concurrent calls and stops it on scope close",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const logDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-code-server-log-" });
        const logFile = path.join(logDir, "spawns.ndjson");
        const { scriptPath } = yield* writeFakeCodeServer({ logFile, delayMs: 80 });
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          T3CODE_WEB_VSCODE_UPSTREAM: "",
          T3CODE_WEB_VSCODE_BIN: scriptPath,
        };

        const managerScope = yield* Scope.make("sequential");
        const managerCtx = yield* Layer.buildWithScope(CodeServerManager.layer, managerScope);
        const manager = yield* CodeServerManager.CodeServerManager.pipe(Effect.provide(managerCtx));

        // Status reports available without launching a process.
        const status = yield* manager.status.pipe(
          Effect.provideService(HostProcess.Environment, env),
        );
        expect(status).toEqual({ webVscodeAvailable: true, webVscodePath: "/vscode/" });
        expect(yield* fs.exists(logFile)).toBe(false);

        // Concurrent requests share one single spawned process.
        const [originA, originB, originC] = yield* Effect.all(
          [
            manager.ensureUpstreamBaseUrl.pipe(Effect.provideService(HostProcess.Environment, env)),
            manager.ensureUpstreamBaseUrl.pipe(Effect.provideService(HostProcess.Environment, env)),
            manager.ensureUpstreamBaseUrl.pipe(Effect.provideService(HostProcess.Environment, env)),
          ],
          { concurrency: "unbounded" },
        );
        expect(originA).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(originB).toBe(originA);
        expect(originC).toBe(originA);

        const logLines = (yield* fs.readFileString(logFile)).trim().split("\n");
        expect(logLines).toHaveLength(1);
        const recorded = JSON.parse(logLines[0]!) as { pid: number; args: string[] };
        expect(recorded.args).toEqual([
          "--auth",
          "none",
          "--disable-telemetry",
          "--bind-addr",
          originA.slice("http://".length),
        ]);

        // Verify the spawned process responds over HTTP.
        const httpClient = yield* HttpClient.HttpClient;
        const { status: httpStatus, body } = yield* httpClient.get(`${originA}/hello`).pipe(
          Effect.flatMap((res) =>
            res.text.pipe(Effect.map((text) => ({ status: res.status, body: text }))),
          ),
          Effect.scoped,
        );
        expect(httpStatus).toBe(200);
        expect(body).toBe(`ok:/hello:${recorded.pid}`);

        // Closing the manager scope cleanly tears down the child process.
        yield* Scope.close(managerScope, Exit.void);
        expect(() => process.kill(recorded.pid, 0)).toThrow();
      }).pipe(Effect.provide(layerBase)),
  );

  it.live("fails promptly when managed code-server exits early", () =>
    Effect.gen(function* () {
      const { scriptPath } = yield* writeFakeCodeServer({ exitImmediately: 2 });
      const manager = yield* CodeServerManager.CodeServerManager;
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        T3CODE_WEB_VSCODE_UPSTREAM: "",
        T3CODE_WEB_VSCODE_BIN: scriptPath,
      };
      const result = yield* manager.ensureUpstreamBaseUrl.pipe(
        Effect.provideService(HostProcess.Environment, env),
        Effect.result,
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("CodeServerStartError");
        expect(result.failure.message).toContain("status 2");
      }
    }).pipe(
      Effect.provide(
        CodeServerManager.layerWithOptions({ readyTimeoutMs: 5_000 }).pipe(
          Layer.provideMerge(layerBase),
        ),
      ),
    ),
  );

  it.live("spawns a fresh code-server after an unexpected exit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawned: Array<ChildProcessSpawner.ChildProcessHandle> = [];
      const spySpawner = ChildProcessSpawner.ChildProcessSpawner.of({
        ...baseSpawner,
        spawn: (command) =>
          baseSpawner.spawn(command).pipe(
            Effect.tap((handle) =>
              Effect.sync(() => {
                spawned.push(handle);
              }),
            ),
          ),
      });
      const logDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-code-server-restart-" });
      const logFile = path.join(logDir, "spawns.ndjson");
      const { scriptPath } = yield* writeFakeCodeServer({ logFile });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        T3CODE_WEB_VSCODE_UPSTREAM: "",
        T3CODE_WEB_VSCODE_BIN: scriptPath,
      };
      const managerCtx = yield* Layer.build(
        CodeServerManager.layer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spySpawner)),
        ),
      );
      const manager = yield* CodeServerManager.CodeServerManager.pipe(Effect.provide(managerCtx));

      const firstOrigin = yield* manager.ensureUpstreamBaseUrl.pipe(
        Effect.provideService(HostProcess.Environment, env),
      );
      const firstHandle = spawned[0];
      expect(firstHandle).toBeDefined();
      const firstRecord = JSON.parse((yield* fs.readFileString(logFile)).trim()) as { pid: number };
      process.kill(firstRecord.pid, "SIGTERM");
      yield* firstHandle!.exitCode.pipe(Effect.result);

      const secondOrigin = yield* manager.ensureUpstreamBaseUrl.pipe(
        Effect.provideService(HostProcess.Environment, env),
      );
      const lines = (yield* fs.readFileString(logFile)).trim().split("\n");
      expect(lines).toHaveLength(2);
      const secondRecord = JSON.parse(lines[1]!) as { pid: number };
      expect(secondRecord.pid).not.toBe(firstRecord.pid);
      expect(secondOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(firstOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    }).pipe(Effect.provide(layerBase)),
  );
});
