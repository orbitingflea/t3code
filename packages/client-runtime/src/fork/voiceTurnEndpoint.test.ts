import { expect, it } from "@effect/vitest";
import { EnvironmentAuthInvalidError } from "@t3tools/contracts/environmentHttp";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD,
  VOICE_TURN_ENDPOINT_HTTP_PATH,
  VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH,
  VOICE_VAD_MODEL_HTTP_PATH,
} from "@t3tools/contracts/fork/voiceTurnEndpoint";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as Story from "../../testkit/story/Story.ts";
import {
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import {
  detectEnvironmentVoiceTurnEndpoint,
  fetchEnvironmentVoiceVadModel,
  prepareEnvironmentVoiceTurnEndpoint,
  VoiceTurnEndpointClientError,
} from "./voiceTurnEndpoint.ts";

const ENV_ID = EnvironmentId.make("env-live-voice");
const INVALID_CREDENTIAL_BODY = Schema.encodeSync(EnvironmentAuthInvalidError)(
  new EnvironmentAuthInvalidError({
    code: "auth_invalid",
    reason: "invalid_credential",
    traceId: "trace-1",
  }),
);

function makePrepared(
  httpAuthorization: PreparedConnection["httpAuthorization"],
): Pick<PreparedConnection, "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"> {
  return {
    environmentId: ENV_ID,
    httpBaseUrl: "https://env.example.test/base",
    httpAuthorization,
    target: new PrimaryConnectionTarget({
      environmentId: ENV_ID,
      label: "Test Env",
      httpBaseUrl: "https://env.example.test/base",
      wsBaseUrl: "wss://env.example.test/base",
    }),
  };
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const unwrapFail = <A, E>(exit: Exit.Exit<A, E>): E | null =>
  Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
    ? exit.cause.reasons[0].error
    : null;

it.effect(
  "calls prepare, detect, and vad-model with bearer auth, maps errors, and rejects HTML fallback",
  () =>
    Effect.gen(function* () {
      const seen: Array<{ method: string; path: string; auth: string | undefined }> = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          seen.push({ method: request.method, path, auth: request.headers.authorization });
          if (path === VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH) {
            return HttpClientResponse.fromWeb(request, jsonResponse({ ready: true }));
          }
          if (path === VOICE_TURN_ENDPOINT_HTTP_PATH) {
            return HttpClientResponse.fromWeb(
              request,
              jsonResponse({
                complete: true,
                probability: 0.91,
                threshold: VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD,
                inferenceMs: 14.2,
              }),
            );
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(Uint8Array.from([1, 2, 3, 4]), {
              status: 200,
              headers: { "content-type": "application/octet-stream" },
            }),
          );
        }),
      );

      const prepared = makePrepared({ _tag: "Bearer", token: "tok_123" });
      const [prep, detected, vadBytes] = yield* Effect.all([
        prepareEnvironmentVoiceTurnEndpoint(prepared),
        detectEnvironmentVoiceTurnEndpoint(prepared, Uint8Array.from([0, 1, 2, 3])),
        fetchEnvironmentVoiceVadModel(prepared),
      ]).pipe(Effect.provideService(HttpClient.HttpClient, client));

      expect(prep).toEqual({ ready: true });
      expect(detected.complete).toBe(true);
      expect(detected.probability).toBe(0.91);
      expect(vadBytes).toEqual(Uint8Array.from([1, 2, 3, 4]));
      expect(seen).toEqual([
        { method: "POST", path: VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH, auth: "Bearer tok_123" },
        { method: "POST", path: VOICE_TURN_ENDPOINT_HTTP_PATH, auth: "Bearer tok_123" },
        { method: "GET", path: VOICE_VAD_MODEL_HTTP_PATH, auth: "Bearer tok_123" },
      ]);

      const errorClient = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new URL(request.url).pathname === VOICE_VAD_MODEL_HTTP_PATH
              ? new Response("<!doctype html>", {
                  status: 200,
                  headers: { "content-type": "text/html; charset=utf-8" },
                })
              : jsonResponse(
                  {
                    code: "model_download_failed",
                    message: "Failed to download.",
                    detail: "HTTP 503",
                  },
                  503,
                ),
          ),
        ),
      );
      const err503 = unwrapFail(
        yield* Effect.exit(
          prepareEnvironmentVoiceTurnEndpoint(prepared).pipe(
            Effect.provideService(HttpClient.HttpClient, errorClient),
          ),
        ),
      );
      expect(err503).toBeInstanceOf(VoiceTurnEndpointClientError);
      expect(err503?.status).toBe(503);
      expect(err503?.code).toBe("model_download_failed");
      expect(err503?.detail).toBe("HTTP 503");

      const htmlErr = unwrapFail(
        yield* Effect.exit(
          fetchEnvironmentVoiceVadModel(prepared).pipe(
            Effect.provideService(HttpClient.HttpClient, errorClient),
          ),
        ),
      );
      expect(htmlErr).toBeInstanceOf(VoiceTurnEndpointClientError);
      expect(htmlErr?.message).toContain("Unexpected content type");

      const auth401Client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, jsonResponse(INVALID_CREDENTIAL_BODY, 401)),
        ),
      );
      const err401 = unwrapFail(
        yield* Effect.exit(
          prepareEnvironmentVoiceTurnEndpoint(prepared).pipe(
            Effect.provideService(HttpClient.HttpClient, auth401Client),
          ),
        ),
      );
      expect(err401).toBeInstanceOf(VoiceTurnEndpointClientError);
      expect(err401?.status).toBe(401);
      expect(err401?.code).toBe("auth_invalid");
    }),
);

it.effect("retries once with a renewed DPoP token after HTTP 401", () => {
  const relayOrigin = "https://voice-relay.example.test";
  const host = Story.HttpAuth.host("voice-turn-dpop", {
    httpBaseUrl: relayOrigin,
    dpopEnabled: true,
  });
  const seenAuth: Array<{ readonly authorization: string; readonly dpop: string }> = [];

  return Story.make({
    name: "voice-turn-dpop-401-renewal",
    initialCloudAccount: { accountId: "account-1" },
    hosts: [host],
  })(
    Story.Relay.linkHost(host, { httpBaseUrl: relayOrigin }),
    Story.do("serve prepare with a one-time 401 and verify DPoP renewal", (state) =>
      Effect.gen(function* () {
        let calls = 0;
        state.host(host).setHttpHandler(VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH, ({ headers }) =>
          Effect.sync(() => {
            calls += 1;
            seenAuth.push({
              authorization: headers.get("authorization") ?? "",
              dpop: headers.get("dpop") ?? "",
            });
            return calls === 1
              ? jsonResponse(INVALID_CREDENTIAL_BODY, 401)
              : jsonResponse({ ready: true });
          }),
        );

        const prepared = {
          environmentId: host.environmentId,
          httpBaseUrl: relayOrigin,
          httpAuthorization: {
            _tag: "Dpop" as const,
            accessToken: "stale-token",
            expiresAtEpochMs: 0,
          },
          target: new RelayConnectionTarget({
            environmentId: host.environmentId,
            label: "Test Env",
          }),
        };
        const result = yield* prepareEnvironmentVoiceTurnEndpoint(prepared).pipe(
          Effect.provide(state.runtimeContext()),
        );
        expect(result).toEqual({ ready: true });
        expect(seenAuth).toHaveLength(2);
        expect(seenAuth[0]?.authorization).toMatch(/^DPoP .+$/);
        expect(seenAuth[1]?.authorization).toMatch(/^DPoP .+$/);
        expect(seenAuth[0]?.authorization).not.toBe(seenAuth[1]?.authorization);
        expect(seenAuth[0]?.dpop).not.toBe("");
        expect(seenAuth[1]?.dpop).not.toBe("");
        expect(seenAuth[0]?.dpop).not.toBe(seenAuth[1]?.dpop);
      }),
    ),
  );
});
