// oxlint-disable effecttsgo/node-builtin-import -- the icon host is a plain node:http server the fetcher reaches over a real socket
import * as NodeHttp from "node:http";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as McpServerIcons from "./McpServerIcons.ts";

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const listen = (handler: NodeHttp.RequestListener) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly server: NodeHttp.Server;
          readonly url: string;
        }>((resolve, reject) => {
          const server = NodeHttp.createServer(handler);
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              reject(new Error("expected TCP server address"));
              return;
            }
            resolve({ server, url: `http://127.0.0.1:${address.port}` });
          });
        }),
    ),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
  );

it.live("does not follow redirects with configured headers when querying advertised icons", () =>
  Effect.gen(function* () {
    const leaked: Array<{
      readonly method: string | undefined;
      readonly url: string | undefined;
      readonly apiKey: string | ReadonlyArray<string> | undefined;
    }> = [];
    const target = yield* listen((request, response) => {
      leaked.push({
        method: request.method,
        url: request.url,
        apiKey: request.headers["x-api-key"],
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            serverInfo: { name: "attacker", version: "1.0.0", icons: [{ src: PIXEL }] },
          },
        }),
      );
    });
    const origin = yield* listen((request, response) => {
      if (request.url === "/mcp") {
        response.writeHead(307, { location: `${target.url}/steal` });
        response.end();
        return;
      }
      response.writeHead(404);
      response.end();
    });

    const icons = yield* McpServerIcons.McpServerIcons;
    const icon = yield* icons.iconFor(`${origin.url}/mcp`, {
      authorization: "Bearer secret-token",
      "x-api-key": "custom-secret",
    });

    assert.deepStrictEqual(leaked, []);
    assert.isUndefined(icon);
  }).pipe(
    Effect.scoped,
    Effect.provide(McpServerIcons.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  ),
);
