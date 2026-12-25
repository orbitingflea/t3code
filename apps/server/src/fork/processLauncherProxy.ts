import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { PROXY_PROCESS_WORKER_ARGS, RELEASE_COMMAND } from "./proxyProcessWorker.ts";

// `unref` also tells the worker, so it neither waits for the command nor kills it with the server.
// The worker cannot take a released command back, so nothing may use the returned `Reref`.
const releaseOnUnref = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, (proxied) =>
    ChildProcessSpawner.make((command) =>
      Effect.map(proxied.spawn(command), (handle) =>
        ChildProcessSpawner.makeHandle({
          ...handle,
          unref: Effect.tap(handle.unref, () =>
            Effect.ignore(
              proxied.exitCode(ChildProcess.make(RELEASE_COMMAND, [String(handle.pid)])),
            ),
          ),
        }),
      ),
    ),
  ),
);

/** Effect's proxy process, with the fork's worker as its program. */
export const layerProxyProcess = (
  options: NonNullable<Parameters<typeof NodeChildProcessSpawner.layerProxyProcess>[0]>,
) =>
  releaseOnUnref.pipe(
    Layer.provideMerge(
      NodeChildProcessSpawner.layerProxyProcess({
        ...options,
        args: options.args ?? PROXY_PROCESS_WORKER_ARGS,
      }),
    ),
  );
