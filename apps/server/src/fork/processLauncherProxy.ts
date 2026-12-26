import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";

import { PROXY_PROCESS_WORKER_ARGS } from "./proxyProcessWorker.ts";

/** Effect's proxy process, with the fork's worker as its program. */
export const layerProxyProcess = (
  options: NonNullable<Parameters<typeof NodeChildProcessSpawner.layerProxyProcess>[0]>,
) =>
  NodeChildProcessSpawner.layerProxyProcess({
    ...options,
    args: options.args ?? PROXY_PROCESS_WORKER_ARGS,
  });
