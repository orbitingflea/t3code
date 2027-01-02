import { PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import {
  allowsDirectLargeAttachmentUpload,
  resolveDirectFileAttachmentCapabilities,
} from "./directLargeAttachments.ts";

const makeRequest = (
  peer: string,
  headers: Record<string, string> = {},
): HttpServerRequest.HttpServerRequest => {
  const base = HttpServerRequest.fromWeb(new Request("http://127.0.0.1/")).modify({
    headers: Headers.fromInput(headers),
  });
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "source") return { remoteAddress: peer };
      return Reflect.get(target, prop, receiver);
    },
  });
};

describe("directLargeAttachments", () => {
  it.effect("keeps upstream behavior when T3CODE_ALLOW_PUBLIC_DIRECT_UPLOADS is unset", () =>
    Effect.gen(function* () {
      const publicProxied = makeRequest("127.0.0.1", { "x-forwarded-for": "203.0.113.7" });
      const tailscalePeer = makeRequest("100.101.102.103");
      const loopback = makeRequest("127.0.0.1");

      expect(yield* allowsDirectLargeAttachmentUpload(publicProxied)).toBe(false);
      expect(yield* resolveDirectFileAttachmentCapabilities(publicProxied)).toBeUndefined();

      expect(yield* allowsDirectLargeAttachmentUpload(tailscalePeer)).toBe(true);
      expect(yield* resolveDirectFileAttachmentCapabilities(tailscalePeer)).toEqual({
        maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
        tailscalePeer: true,
      });

      expect(yield* allowsDirectLargeAttachmentUpload(loopback)).toBe(true);
      expect(yield* resolveDirectFileAttachmentCapabilities(loopback)).toEqual({
        maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
      });
    }).pipe(Effect.provideService(HostProcess.Environment, {})),
  );

  it.effect(
    "allows direct large uploads on public and loopback-proxied routes when T3CODE_ALLOW_PUBLIC_DIRECT_UPLOADS=1",
    () =>
      Effect.gen(function* () {
        const publicProxied = makeRequest("127.0.0.1", { "x-forwarded-for": "203.0.113.7" });
        const publicPeer = makeRequest("203.0.113.7");
        const loopbackWithoutXff = makeRequest("127.0.0.1");
        const tailscalePeer = makeRequest("100.101.102.103");

        expect(yield* allowsDirectLargeAttachmentUpload(publicProxied)).toBe(true);
        expect(yield* resolveDirectFileAttachmentCapabilities(publicProxied)).toEqual({
          maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
          directUpload: true,
        });

        expect(yield* allowsDirectLargeAttachmentUpload(publicPeer)).toBe(true);
        expect(yield* resolveDirectFileAttachmentCapabilities(publicPeer)).toEqual({
          maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
          directUpload: true,
        });

        expect(yield* allowsDirectLargeAttachmentUpload(loopbackWithoutXff)).toBe(true);
        expect(yield* resolveDirectFileAttachmentCapabilities(loopbackWithoutXff)).toEqual({
          maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
          directUpload: true,
        });

        expect(yield* resolveDirectFileAttachmentCapabilities(tailscalePeer)).toEqual({
          maxUploadBytes: PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
          tailscalePeer: true,
          directUpload: true,
        });
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          T3CODE_ALLOW_PUBLIC_DIRECT_UPLOADS: "1",
        }),
      ),
  );

  it.effect("still rejects Cloudflare and T3 Connect tunnel requests carrying cf-ray", () =>
    Effect.gen(function* () {
      const cfTunnel = makeRequest("127.0.0.1", {
        "x-forwarded-for": "203.0.113.7",
        "cf-ray": "8f1-SJC",
      });
      const cfDirect = makeRequest("127.0.0.1", { "cf-ray": "8f1-SJC" });

      expect(yield* allowsDirectLargeAttachmentUpload(cfTunnel)).toBe(false);
      expect(yield* resolveDirectFileAttachmentCapabilities(cfTunnel)).toBeUndefined();
      expect(yield* allowsDirectLargeAttachmentUpload(cfDirect)).toBe(false);
      expect(yield* resolveDirectFileAttachmentCapabilities(cfDirect)).toBeUndefined();
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        T3CODE_ALLOW_PUBLIC_DIRECT_UPLOADS: "1",
      }),
    ),
  );

  it.effect("stays disabled for non-1 values of T3CODE_ALLOW_PUBLIC_DIRECT_UPLOADS", () =>
    Effect.gen(function* () {
      const publicProxied = makeRequest("127.0.0.1", { "x-forwarded-for": "203.0.113.7" });

      expect(yield* allowsDirectLargeAttachmentUpload(publicProxied)).toBe(false);
      expect(yield* resolveDirectFileAttachmentCapabilities(publicProxied)).toBeUndefined();
    }).pipe(
      Effect.provideService(HostProcess.Environment, {
        T3CODE_ALLOW_PUBLIC_DIRECT_UPLOADS: "0",
      }),
    ),
  );
});
