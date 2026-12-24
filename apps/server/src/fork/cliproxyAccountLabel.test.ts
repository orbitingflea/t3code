import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { makeCliproxyApi } from "../usage/cliproxyApi.ts";

const config = {
  kind: "cliproxy",
  url: "http://hub.test:8317",
  managementKey: "management-secret",
  enabled: true,
} as const;

describe("CLIProxyAPI hub account labels", () => {
  it.effect("trims non-empty account labels and omits blank or missing ones", () =>
    Effect.gen(function* () {
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          if (path.endsWith("/auth-files")) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                files: [
                  {
                    id: "first.json",
                    auth_index: "a",
                    provider: "claude",
                    label: " Work ",
                    email: "first@example.com",
                  },
                  {
                    id: "second.json",
                    auth_index: "b",
                    provider: "claude",
                    label: "   ",
                    email: "second@example.com",
                  },
                  {
                    id: "third.json",
                    auth_index: "c",
                    provider: "claude",
                    email: "third@example.com",
                  },
                ],
              }),
            );
          }
          if (path.endsWith("/auth-files/models")) {
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
          }
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              status_code: 200,
              body: JSON.stringify({ five_hour: { utilization: 10, resets_at: null } }),
            }),
          );
        }),
      );
      const api = yield* makeCliproxyApi.pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provide(NodeCrypto.layer),
      );
      const { accounts } = yield* api.readAccounts(config);
      expect(accounts.map((account) => account.label)).toEqual(["Work", undefined, undefined]);
    }),
  );
});
