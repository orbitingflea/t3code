import { expect, it } from "@effect/vitest";
import {
  EnvironmentAuthInvalidError,
  EnvironmentId,
  VOICE_TURN_ENDPOINT_DEFAULT_THRESHOLD,
  VOICE_TURN_ENDPOINT_HTTP_PATH,
  VOICE_TURN_ENDPOINT_PREPARE_HTTP_PATH,
  VOICE_VAD_MODEL_HTTP_PATH,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import {
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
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
  relay = false,
): Pick<PreparedConnection, "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"> {
  return {
    environmentId: ENV_ID,
    httpBaseUrl: "https://env.example.test/base",
    httpAuthorization,
    target: relay
      ? new RelayConnectionTarget({ environmentId: ENV_ID, label: "Test Env" })
      : new PrimaryConnectionTarget({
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

it.effect("calls prepare, detect, and vad-model with bearer auth and maps structured errors", () =>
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
          jsonResponse(
            { code: "model_download_failed", message: "Failed to download.", detail: "HTTP 503" },
            503,
          ),
        ),
      ),
    );
    const failed = yield* Effect.exit(
      prepareEnvironmentVoiceTurnEndpoint(prepared).pipe(
        Effect.provideService(HttpClient.HttpClient, errorClient),
      ),
    );
    expect(Exit.isFailure(failed)).toBe(true);
    if (Exit.isFailure(failed)) {
      const err = failed.cause.reasons[0]?._tag === "Fail" ? failed.cause.reasons[0].error : null;
      expect(err).toBeInstanceOf(VoiceTurnEndpointClientError);
      expect((err as VoiceTurnEndpointClientError).status).toBe(503);
      expect((err as VoiceTurnEndpointClientError).code).toBe("model_download_failed");
      expect((err as VoiceTurnEndpointClientError).detail).toBe("HTTP 503");
    }
  }),
);

it.effect("retries once with a renewed DPoP token after HTTP 401", () =>
  Effect.gen(function* () {
    let calls = 0;
    const seenAuth: string[] = [];
    const client = HttpClient.make((request) =>
      Effect.sync(() => {
        calls += 1;
        seenAuth.push(`${request.headers.authorization ?? ""}|${request.headers.dpop ?? ""}`);
        return HttpClientResponse.fromWeb(
          request,
          calls === 1 ? jsonResponse(INVALID_CREDENTIAL_BODY, 401) : jsonResponse({ ready: true }),
        );
      }),
    );

    const prepared = makePrepared(
      { _tag: "Dpop", accessToken: "dpop_old", expiresAtEpochMs: 1_900_000_000_000 },
      true,
    );
    const fakeSigner = Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, {
      createProof: ({ accessToken }: { readonly accessToken: string }) =>
        Effect.succeed(`proof_${accessToken}`),
    } as unknown as ManagedRelay.ManagedRelayDpopSigner["Service"]);
    const fakeRemoteAuth = Layer.succeed(
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
      {
        authorizeDpopHttp: ({ rejectedAccessToken }: { rejectedAccessToken?: string }) =>
          Effect.succeed({
            httpBaseUrl: "https://env.example.test/base",
            httpAuthorization: {
              _tag: "Dpop" as const,
              accessToken: rejectedAccessToken === undefined ? "dpop_first" : "dpop_renewed",
              expiresAtEpochMs: 1_900_000_000_000,
            },
          }),
      } as unknown as RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"],
    );

    const result = yield* prepareEnvironmentVoiceTurnEndpoint(prepared).pipe(
      Effect.provide(
        Layer.mergeAll(Layer.succeed(HttpClient.HttpClient, client), fakeSigner, fakeRemoteAuth),
      ),
    );
    expect(result).toEqual({ ready: true });
    expect(seenAuth).toEqual([
      "DPoP dpop_first|proof_dpop_first",
      "DPoP dpop_renewed|proof_dpop_renewed",
    ]);
  }),
);
