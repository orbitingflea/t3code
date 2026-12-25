import type * as CodexClient from "effect-codex-app-server/client";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { T3BashUnavailableError } from "./BashAccess.ts";

export const requireCodexBash = (
  client: Pick<CodexClient.CodexAppServerClient["Service"], "request">,
  threadId: string,
  serverName: string,
  startupGraceMs: number,
) =>
  client.request("mcpServerStatus/list", { threadId, serverName, detail: "toolsAndAuthOnly" }).pipe(
    Effect.map(({ data }) => data.find((server) => server.name === serverName)),
    Effect.repeat({
      while: (server) => server?.runtimeStatus === "starting",
      schedule: Schedule.spaced("100 millis"),
    }),
    Effect.timeout(startupGraceMs),
    Effect.filterOrFail(
      (server) =>
        server?.runtimeStatus === "connected" &&
        Object.values(server.tools).some((tool) => tool.name === "bash"),
    ),
    Effect.tapError((cause) => Effect.logWarning("Codex did not offer T3 Bash", { cause })),
    Effect.mapError(() => new T3BashUnavailableError()),
  );
