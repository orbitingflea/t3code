import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect } from "vite-plus/test";

import * as RemoteOpenTargets from "../environment/RemoteOpenTargets.ts";
import * as ProcessRunner from "../processRunner.ts";

const layerEmptySpawner = Layer.succeed(
  ChildProcessSpawner.ChildProcessSpawner,
  ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(1),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  ),
);

const LAN_ADDRESS = "192.168.10.20";

const layerNet = (sshdListening: boolean) =>
  Layer.succeed(NetService.NetService, {
    canListenOnHost: () => Effect.succeed(true),
    probeListenOnHost: () => Effect.succeed(true),
    isPortAvailableOnLoopback: () => Effect.succeed(true),
    hasListenerOnHost: (_port, host) =>
      Effect.succeed(
        sshdListening && (host === "127.0.0.1" || host === "::1" || host === LAN_ADDRESS),
      ),
    reserveLoopbackPort: () => Effect.succeed(40_000),
    findAvailablePort: (preferred) => Effect.succeed(preferred),
  });

const resolveTargetsWithEnv = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly sshdListening: boolean;
  readonly hostname?: string;
  readonly username?: string | null;
}) =>
  Effect.flatMap(RemoteOpenTargets.RemoteOpenTargets, (service) => service.resolveTargets()).pipe(
    Effect.provideService(HostProcess.Environment, input.env),
    Effect.provideService(HostProcess.Hostname, input.hostname ?? "web-box"),
    Effect.provideService(HostProcess.Username, input.username ?? "server-user"),
    Effect.provideService(
      HostProcess.Addresses,
      Effect.succeed(new Set(["127.0.0.1", "::1", LAN_ADDRESS])),
    ),
    Effect.provide(
      RemoteOpenTargets.layer.pipe(
        Layer.provide(Layer.mergeAll(layerNet(input.sshdListening), ProcessRunner.layer)),
        Layer.provide(layerEmptySpawner),
      ),
    ),
  );

describe("configured remote open SSH target", () => {
  it.effect("advertises configured alias even without local port-22 sshd or Tailscale", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargetsWithEnv({
        env: { T3CODE_REMOTE_OPEN_SSH_HOST: "my-t3-host" },
        sshdListening: false,
      });
      expect(targets).toEqual([{ kind: "configured", host: "my-t3-host" }]);
    }),
  );

  it.effect("prepends configured user@host ahead of mDNS when sshd listens", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargetsWithEnv({
        env: { T3CODE_REMOTE_OPEN_SSH_HOST: "alice@dev.example.com" },
        sshdListening: true,
        hostname: "dev-box",
        username: "ubuntu",
      });
      expect(targets).toEqual([
        { kind: "configured", host: "dev.example.com", username: "alice" },
        { kind: "mdns", host: "dev-box.local", username: "ubuntu" },
      ]);
    }),
  );

  it.effect("applies optional T3CODE_REMOTE_OPEN_SSH_USER override", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargetsWithEnv({
        env: {
          T3CODE_REMOTE_OPEN_SSH_HOST: "dev.example.com",
          T3CODE_REMOTE_OPEN_SSH_USER: "deploy",
        },
        sshdListening: false,
      });
      expect(targets).toEqual([
        { kind: "configured", host: "dev.example.com", username: "deploy" },
      ]);
    }),
  );

  it.effect("parses inline host:port and user@host:port in T3CODE_REMOTE_OPEN_SSH_HOST", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargetsWithEnv({
        env: { T3CODE_REMOTE_OPEN_SSH_HOST: "alice@dev.example.com:2222" },
        sshdListening: false,
      });
      expect(targets).toEqual([
        { kind: "configured", host: "dev.example.com", username: "alice", port: 2222 },
      ]);
    }),
  );

  it.effect("normalizes port 22 to omitted in host and T3CODE_REMOTE_OPEN_SSH_PORT", () =>
    Effect.gen(function* () {
      const fromHost = yield* resolveTargetsWithEnv({
        env: { T3CODE_REMOTE_OPEN_SSH_HOST: "alice@dev.example.com:22" },
        sshdListening: false,
      });
      expect(fromHost).toEqual([
        { kind: "configured", host: "dev.example.com", username: "alice" },
      ]);

      const overriddenToDefault = yield* resolveTargetsWithEnv({
        env: {
          T3CODE_REMOTE_OPEN_SSH_HOST: "alice@dev.example.com:2222",
          T3CODE_REMOTE_OPEN_SSH_PORT: "22",
        },
        sshdListening: false,
      });
      expect(overriddenToDefault).toEqual([
        { kind: "configured", host: "dev.example.com", username: "alice" },
      ]);
    }),
  );

  it.effect("applies optional T3CODE_REMOTE_OPEN_SSH_PORT override", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargetsWithEnv({
        env: {
          T3CODE_REMOTE_OPEN_SSH_HOST: "dev.example.com",
          T3CODE_REMOTE_OPEN_SSH_USER: "deploy",
          T3CODE_REMOTE_OPEN_SSH_PORT: "22022",
        },
        sshdListening: false,
      });
      expect(targets).toEqual([
        { kind: "configured", host: "dev.example.com", username: "deploy", port: 22022 },
      ]);
    }),
  );

  it.effect("ignores invalid T3CODE_REMOTE_OPEN_SSH_HOST and falls back to discovery", () =>
    Effect.gen(function* () {
      const targets = yield* resolveTargetsWithEnv({
        env: { T3CODE_REMOTE_OPEN_SSH_HOST: "dev.example.com:99999" },
        sshdListening: true,
        hostname: "dev-box",
        username: "ubuntu",
      });
      expect(targets).toEqual([{ kind: "mdns", host: "dev-box.local", username: "ubuntu" }]);
    }),
  );

  it.effect(
    "ignores invalid T3CODE_REMOTE_OPEN_SSH_USER and T3CODE_REMOTE_OPEN_SSH_PORT while keeping valid host",
    () =>
      Effect.gen(function* () {
        const targets = yield* resolveTargetsWithEnv({
          env: {
            T3CODE_REMOTE_OPEN_SSH_HOST: "alice@dev.example.com:2222",
            T3CODE_REMOTE_OPEN_SSH_USER: "-bad-user",
            T3CODE_REMOTE_OPEN_SSH_PORT: "70000",
          },
          sshdListening: false,
        });
        expect(targets).toEqual([
          { kind: "configured", host: "dev.example.com", username: "alice", port: 2222 },
        ]);
      }),
  );

  it.effect(
    "keeps discovered mDNS target when configured target uses a different port on the same host",
    () =>
      Effect.gen(function* () {
        const targets = yield* resolveTargetsWithEnv({
          env: { T3CODE_REMOTE_OPEN_SSH_HOST: "ubuntu@dev-box.local:2222" },
          sshdListening: true,
          hostname: "dev-box",
          username: "ubuntu",
        });
        expect(targets).toEqual([
          { kind: "configured", host: "dev-box.local", username: "ubuntu", port: 2222 },
          { kind: "mdns", host: "dev-box.local", username: "ubuntu" },
        ]);
      }),
  );
});
