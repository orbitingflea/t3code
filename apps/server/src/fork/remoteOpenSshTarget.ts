import {
  parseRemoteOpenSshPort,
  parseRemoteOpenSshTarget,
} from "@t3tools/contracts/fork/remoteOpenSshTarget";
import type { RemoteOpenTarget } from "@t3tools/contracts/editor";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

const REMOTE_OPEN_SSH_HOST_ENV = "T3CODE_REMOTE_OPEN_SSH_HOST";
const REMOTE_OPEN_SSH_USER_ENV = "T3CODE_REMOTE_OPEN_SSH_USER";
const REMOTE_OPEN_SSH_PORT_ENV = "T3CODE_REMOTE_OPEN_SSH_PORT";

const readConfiguredRemoteOpenTarget = Effect.fn("ForkRemoteOpenSshTarget.read")(function* () {
  const env = yield* HostProcess.Environment;
  const rawHost = env[REMOTE_OPEN_SSH_HOST_ENV];
  if (rawHost === undefined) return null;

  const parsed = parseRemoteOpenSshTarget(rawHost);
  if (parsed._tag === "empty") return null;
  if (parsed._tag === "invalid") {
    yield* Effect.logWarning("Ignoring invalid T3CODE_REMOTE_OPEN_SSH_HOST.", {
      reason: parsed.reason,
    });
    return null;
  }

  let username = parsed.target.username;
  const rawUser = env[REMOTE_OPEN_SSH_USER_ENV]?.trim();
  if (rawUser !== undefined && rawUser.length > 0) {
    if (rawUser.includes("://")) {
      yield* Effect.logWarning("Ignoring invalid T3CODE_REMOTE_OPEN_SSH_USER.", {
        reason: "SSH username cannot include a URI scheme.",
      });
    } else {
      const withExplicitUser = parseRemoteOpenSshTarget(`${rawUser}@${parsed.target.host}`);
      if (withExplicitUser._tag === "ok") {
        username = withExplicitUser.target.username;
      } else if (withExplicitUser._tag === "invalid") {
        yield* Effect.logWarning("Ignoring invalid T3CODE_REMOTE_OPEN_SSH_USER.", {
          reason: withExplicitUser.reason,
        });
      }
    }
  }

  let port = parsed.target.port;
  const rawPort = env[REMOTE_OPEN_SSH_PORT_ENV];
  if (rawPort !== undefined) {
    const parsedPort = parseRemoteOpenSshPort(rawPort);
    if (parsedPort._tag === "ok") {
      port = parsedPort.port;
    } else if (parsedPort._tag === "invalid") {
      yield* Effect.logWarning("Ignoring invalid T3CODE_REMOTE_OPEN_SSH_PORT.", {
        reason: parsedPort.reason,
      });
    }
  }

  const target: RemoteOpenTarget = {
    kind: "configured",
    host: parsed.target.host,
    ...(username === undefined ? {} : { username }),
    ...(port === undefined ? {} : { port }),
  };
  return target;
});

/**
 * Prepends `T3CODE_REMOTE_OPEN_SSH_HOST` (plus optional `_USER`/`_PORT`) ahead of discovery,
 * even when local port-22 sshd probing finds no listener.
 */
export const withConfiguredRemoteOpenTarget = Effect.fn("ForkRemoteOpenSshTarget.withConfigured")(
  function* <E, R>(discoverTargets: Effect.Effect<ReadonlyArray<RemoteOpenTarget>, E, R>) {
    const configured = yield* readConfiguredRemoteOpenTarget();
    const discovered = yield* discoverTargets;
    if (configured === null) return discovered;
    return [
      configured,
      ...discovered.filter(
        (target) =>
          target.host !== configured.host ||
          target.username !== configured.username ||
          target.port !== configured.port,
      ),
    ];
  },
);
