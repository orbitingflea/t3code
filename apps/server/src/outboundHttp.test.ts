import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vite-plus/test";

import { makeGrpcDispatcher } from "./fork/speechSynthesis/googleChirpGrpc.ts";
import {
  builtinFetchUsesHttp2,
  createOutboundFetch,
  ignoreMacosTypeOfServiceEinval,
  installHttp1FetchDispatcher,
  loadUndici,
  trustSystemCertificates,
} from "./outboundHttp.ts";

// Non-secret, self-signed 127.0.0.1 certificate, valid until 2126; ALPN h2 requires TLS.
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3EwCztQysKTvzdcR
g0LWq+axzUd4tHi9PyMdqh7PlGShRANCAARfQpoLgv/tOsHWCLriDza7Ruaey2b7
mR/nS6mLu6W7+agkEqDm0mE3F/ngpPjL4Jj0IGadeMcKNKFRSBgiLdfn
-----END PRIVATE KEY-----
`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBsDCCAVagAwIBAgIUWbn2Wt5kTxii1UU57NJMt/wTaUgwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZdDNjb2RlIG91dGJvdW5kIGh0dHAgdGVzdDAgFw0yNjEwMTEy
MjQyMzZaGA8yMTI2MDkxNzIyNDIzNlowJDEiMCAGA1UEAwwZdDNjb2RlIG91dGJv
dW5kIGh0dHAgdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABF9CmguC/+06
wdYIuuIPNrtG5p7LZvuZH+dLqYu7pbv5qCQSoObSYTcX+eCk+MvgmPQgZp14xwo0
oVFIGCIt1+ejZDBiMB0GA1UdDgQWBBSsekAc30Q/zdIE/tvVDQKJL5oiCDAfBgNV
HSMEGDAWgBSsekAc30Q/zdIE/tvVDQKJL5oiCDAPBgNVHRMBAf8EBTADAQH/MA8G
A1UdEQQIMAaHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIgebUrkyP56242EJB7nCV7
A+Ke/q0rNPya3fjQa9O5B+kCIQC1SfmdNaFcNJ4JINlus4FfrRnfKiADS2MIJR9f
99BN0A==
-----END CERTIFICATE-----
`;

const server = NodeHttp2.createSecureServer(
  { allowHTTP1: true, key: TEST_KEY, cert: TEST_CERT },
  (request, response) => response.end(request.httpVersion),
);
let origin = "";
const defaultCaCertificates = NodeTls.getCACertificates("default");
const defaultDispatcher = Undici.getGlobalDispatcher();
const defaultAttemptTimeout = NodeNet.getDefaultAutoSelectFamilyAttemptTimeout();

beforeAll(async () => {
  NodeTls.setDefaultCACertificates([...defaultCaCertificates, TEST_CERT]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `https://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/`;
});

afterEach(() => {
  Undici.setGlobalDispatcher(defaultDispatcher);
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(defaultAttemptTimeout);
});

afterAll(async () => {
  NodeTls.setDefaultCACertificates(defaultCaCertificates);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const versionViaGlobalDispatcher = async () => (await Undici.request(origin)).body.text();

const versionViaBuiltinFetch = () =>
  HttpClient.get(origin).pipe(
    Effect.flatMap((response) => response.text),
    Effect.provide(FetchHttpClient.layer),
  );

describe("installHttp1FetchDispatcher", () => {
  it("makes the global dispatcher negotiate HTTP/1.1 and keeps the env proxy agent", async () => {
    Undici.setGlobalDispatcher(new Undici.Agent());
    expect(await versionViaGlobalDispatcher()).toBe("2.0");

    installHttp1FetchDispatcher();
    expect(await versionViaGlobalDispatcher()).toBe("1.1");

    Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
    installHttp1FetchDispatcher();
    expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
  });

  // Only bundled undici 8 (Node 26+) offers fetch h2 and can prove dispatcher replacement.
  it.effect.runIf(builtinFetchUsesHttp2(process.versions.undici))(
    "moves the built-in fetch off HTTP/2",
    () =>
      Effect.gen(function* () {
        expect(yield* versionViaBuiltinFetch()).toBe("2.0");
        installHttp1FetchDispatcher();
        expect(yield* versionViaBuiltinFetch()).toBe("1.1");
      }),
  );

  it("preserves a legacy v1 EnvHttpProxyAgent when loading undici 8", async () => {
    let proxyHits = 0;
    const proxy = NodeNet.createServer((clientSocket) => {
      clientSocket.once("data", (chunk) => {
        const match = /^CONNECT ([^:\s]+):(\d+) HTTP\/1\.1\r\n/i.exec(chunk.toString("latin1"));
        if (!match) {
          clientSocket.destroy();
          return;
        }
        proxyHits += 1;
        const upstream = NodeNet.connect(Number(match[2]), match[1], () => {
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        upstream.on("error", () => clientSocket.destroy());
        clientSocket.on("error", () => upstream.destroy());
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const proxyPort = (proxy.address() as NodeNet.AddressInfo).port;
    const proxyUrl = `http://127.0.0.1:${proxyPort}`;
    vi.stubEnv("https_proxy", proxyUrl);
    vi.stubEnv("HTTPS_PROXY", proxyUrl);
    vi.stubEnv("http_proxy", "");
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("no_proxy", "");

    const globals = globalThis as Record<symbol, unknown>;
    const legacy = { constructor: { name: "EnvHttpProxyAgent" } };
    globals[Symbol.for("undici.globalDispatcher.1")] = legacy;
    globals[Symbol.for("undici.globalDispatcher.2")] = undefined;

    let restored: Undici.Dispatcher | undefined;
    try {
      const undici = loadUndici();
      restored = undici.getGlobalDispatcher();
      expect(restored).toBeInstanceOf(undici.EnvHttpProxyAgent);
      expect(globals[Symbol.for("undici.globalDispatcher.1")]).toBe(legacy);
      expect(await versionViaGlobalDispatcher()).toBe("1.1");
      expect(proxyHits).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      await restored?.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});

describe("trustSystemCertificates", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("preserves OpenSSL trust when only extra certificates are enumerable", () => {
    trustSystemCertificates({
      getCACertificates: (type) =>
        type === "system" ? [TEST_CERT] : [NodeTls.rootCertificates[0]!],
      setDefaultCACertificates: () => expect.unreachable("OpenSSL roots cannot be replaced"),
    });
  });

  it("deduplicates system CAs against default formatting differences and repeated system entries", () => {
    const defaultRoot = NodeTls.rootCertificates[0]!.trim();
    const reformattedDefault = `${defaultRoot.replaceAll("\n", "\r\n")}\r\n`;
    const systemCalls: Array<Parameters<typeof NodeTls.setDefaultCACertificates>[0]> = [];

    trustSystemCertificates({
      getCACertificates: (type) => {
        if (type === "system") return [reformattedDefault, `${defaultRoot}\n`];
        return type === "default" ? [defaultRoot] : [];
      },
      setDefaultCACertificates: (certs) => {
        systemCalls.push(certs);
      },
    });
    expect(systemCalls).toEqual([]);

    trustSystemCertificates({
      getCACertificates: (type) => {
        if (type === "system") {
          return [reformattedDefault, TEST_CERT, TEST_CERT.replaceAll("\n", "\r\n")];
        }
        return type === "default" ? [defaultRoot] : [];
      },
      setDefaultCACertificates: (certs) => {
        systemCalls.push(certs);
      },
    });
    expect(systemCalls).toEqual([[defaultRoot, TEST_CERT]]);
  });

  it("skips an expired system CA", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2127, 0, 1) });
    try {
      trustSystemCertificates({
        getCACertificates: (type) => {
          if (type === "system") return [TEST_CERT];
          return type === "default" ? [NodeTls.rootCertificates[0]!] : [];
        },
        setDefaultCACertificates: () => expect.unreachable("The only new CA has expired"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.effect("trusts a system-only CA", () =>
    Effect.gen(function* () {
      const previous = NodeTls.getCACertificates("default");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeTls.setDefaultCACertificates(previous)),
      );
      NodeTls.setDefaultCACertificates(defaultCaCertificates);
      vi.stubEnv("no_proxy", "127.0.0.1");
      Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
      expect(yield* Effect.flip(versionViaBuiltinFetch())).toMatchObject({
        reason: {
          _tag: "TransportError",
          cause: { cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } },
        },
      });
      trustSystemCertificates({
        getCACertificates: (type) =>
          type === "system" ? [TEST_CERT] : NodeTls.getCACertificates(type),
        setDefaultCACertificates: NodeTls.setDefaultCACertificates,
      });
      yield* versionViaBuiltinFetch();
      expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
      const dispatcher = makeGrpcDispatcher();
      yield* Effect.addFinalizer(() => Effect.promise(() => dispatcher.destroy()));
      const grpcVersion = yield* Effect.promise(async () =>
        (await Undici.request(origin, { dispatcher })).body.text(),
      );
      expect(grpcVersion).toBe("2.0");
    }).pipe(Effect.scoped),
  );
});

describe("ignoreMacosTypeOfServiceEinval", () => {
  const errnoError = (code: string) =>
    Object.assign(new Error(`setTypeOfService ${code}`), { code, syscall: "setTypeOfService" });

  it("swallows only an Error with code EINVAL on macOS", () => {
    let error: unknown = errnoError("EINVAL");
    const prototype = {
      setTypeOfService(this: NodeNet.Socket, _typeOfService: number): NodeNet.Socket {
        throw error;
      },
    };
    ignoreMacosTypeOfServiceEinval("darwin", prototype);

    const socket = new NodeNet.Socket();
    expect(prototype.setTypeOfService.call(socket, 0)).toBe(socket);

    error = errnoError("EPERM");
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow(error);

    error = { code: "EINVAL" };
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow();
  });
});

describe("createOutboundFetch", () => {
  it("defers preparation for plain loopback HTTP and prepares on HTTPS or remote URLs", async () => {
    let prepareCalls = 0;
    const seenUrls: string[] = [];
    const fakeFetch = (async (input: Parameters<typeof globalThis.fetch>[0]) => {
      seenUrls.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      return new Response("ok");
    }) as typeof globalThis.fetch;

    const outboundFetch = createOutboundFetch(() => {
      prepareCalls += 1;
    }, fakeFetch);

    await outboundFetch("http://127.0.0.1:3773/api/health");
    await outboundFetch(new URL("http://localhost:3773/api/health"));
    await outboundFetch(new Request("http://[::1]:3773/api/health"));
    expect(prepareCalls).toBe(0);

    await outboundFetch("https://127.0.0.1:8443/api/health");
    expect(prepareCalls).toBe(1);

    await outboundFetch("http://192.168.1.5:3773/api/health");
    expect(prepareCalls).toBe(2);

    await outboundFetch(new Request("https://api.t3.codes/v1/status"));
    expect(prepareCalls).toBe(3);

    expect(seenUrls).toEqual([
      "http://127.0.0.1:3773/api/health",
      "http://localhost:3773/api/health",
      "http://[::1]:3773/api/health",
      "https://127.0.0.1:8443/api/health",
      "http://192.168.1.5:3773/api/health",
      "https://api.t3.codes/v1/status",
    ]);
  });
});
