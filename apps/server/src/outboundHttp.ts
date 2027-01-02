// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect Crypto has no X.509 parser.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import type * as Undici from "undici";

// undici is external to the CLI bundle; Node single-executables can load it from disk only with require.
const requireUndici = NodeModule.createRequire(import.meta.url);
const GLOBAL_DISPATCHER_V1 = Symbol.for("undici.globalDispatcher.1");
const GLOBAL_DISPATCHER_V2 = Symbol.for("undici.globalDispatcher.2");

function legacyGlobalDispatcher(): { constructor?: { name?: string } } | undefined {
  const globals = globalThis as Record<symbol, { constructor?: { name?: string } } | undefined>;
  return globals[GLOBAL_DISPATCHER_V2] === undefined ? globals[GLOBAL_DISPATCHER_V1] : undefined;
}

export const loadUndici = (): typeof Undici => {
  // Node 22/24 bundle undici 6/7 (globalDispatcher.1 only). Loading npm undici 8 writes a direct
  // Agent to both symbols, dropping Node's v1 dispatcher and --use-env-proxy / NODE_USE_ENV_PROXY.
  const legacy = legacyGlobalDispatcher();
  const undici = requireUndici("undici") as typeof Undici;
  if (legacy !== undefined) {
    if (legacy.constructor?.name === "EnvHttpProxyAgent") {
      undici.setGlobalDispatcher(makeOutboundDispatcher(undici, {}, {}));
    }
    (globalThis as Record<symbol, unknown>)[GLOBAL_DISPATCHER_V1] = legacy;
  }
  return undici;
};

/** Node 26 bundles h2-capable undici 8; Electron stays on HTTP/1.1 with 7. */
export const builtinFetchUsesHttp2 = (bundledUndiciVersion: string | undefined) =>
  Number.parseInt(bundledUndiciVersion ?? "", 10) >= 8;

/** Use fetch's proxy and certificate settings. Only direct connections use a custom lookup. */
export function makeOutboundDispatcher(
  undici: typeof Undici,
  {
    lookup,
    connect,
    ...options
  }: {
    lookup?: NodeNet.LookupFunction;
    connect?: Undici.EnvHttpProxyAgent.Options["connect"];
    allowH2?: boolean;
    keepAliveTimeout?: number;
  } = {},
  // Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
  proxy: Undici.EnvHttpProxyAgent.Options | null | undefined = undici.getGlobalDispatcher()
    .constructor.name === "EnvHttpProxyAgent"
    ? {}
    : undefined,
): Undici.Dispatcher {
  const mergedConnect =
    typeof connect === "function"
      ? connect
      : {
          ...(typeof connect === "object" && connect !== null ? connect : {}),
          ...(lookup !== undefined ? { lookup } : {}),
        };
  const agent = { allowH2: false, ...options, connect: mergedConnect };
  return proxy == null
    ? new undici.Agent(agent)
    : new undici.EnvHttpProxyAgent({
        ...proxy,
        ...agent,
        // ProxyAgent's connector forces h2 and ignores allowH2; replace it for HTTPS proxies.
        clientFactory: (origin) => new undici.Pool(origin, { allowH2: false, connect: {} }),
      });
}

/** Preserves the EnvHttpProxyAgent installed by --use-env-proxy / NODE_USE_ENV_PROXY. */
export function installHttp1FetchDispatcher(): void {
  const undici = loadUndici();
  undici.setGlobalDispatcher(makeOutboundDispatcher(undici));
}

/** Avoids uncaught idle-timeout errors on h2 streams (https://github.com/nodejs/undici/issues/5936). */
function keepOutboundFetchOnHttp1(): void {
  if (builtinFetchUsesHttp2(process.versions.undici)) installHttp1FetchDispatcher();
  else if (legacyGlobalDispatcher()?.constructor?.name === "EnvHttpProxyAgent") loadUndici();
}

// @types/node does not declare setTypeOfService yet.
type TypeOfServiceSocket = {
  setTypeOfService?: (this: NodeNet.Socket, typeOfService: number) => NodeNet.Socket;
};

// Bundled undici calls this from a socket callback without catching. On macOS,
// EINVAL after a peer reset must not exit the server over an optional QoS hint.
export function ignoreMacosTypeOfServiceEinval(
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before ACP dispatch without loading the Effect graph.
  platform = process.platform,
  socketPrototype: TypeOfServiceSocket = NodeNet.Socket.prototype as TypeOfServiceSocket,
): void {
  if (platform !== "darwin") return;
  const setTypeOfService = socketPrototype.setTypeOfService;
  if (typeof setTypeOfService !== "function") return;
  socketPrototype.setTypeOfService = function (...args) {
    try {
      return setTypeOfService.apply(this, args);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EINVAL") return this;
      throw error;
    }
  };
}

type CaStore = {
  getCACertificates: typeof NodeTls.getCACertificates;
  setDefaultCACertificates: typeof NodeTls.setDefaultCACertificates;
};

const PEM_CERT_BODY = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/;
const LOOPBACK_PLAIN_HTTP_URL = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)/i;

function certificateIdentity(pem: string): string {
  const match = PEM_CERT_BODY.exec(pem);
  return match === null ? pem.trim() : match[1]!.replace(/\s+/g, "");
}

function fetchInputUrl(input: Parameters<typeof globalThis.fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isLoopbackPlainHttpUrl(url: string): boolean {
  return LOOPBACK_PLAIN_HTTP_URL.test(url);
}

/** Add the OS roots that a corporate proxy or private server may rely on. */
export function trustSystemCertificates(tls: CaStore = NodeTls): void {
  const current = tls.getCACertificates("default");
  // With --use-openssl-ca only NODE_EXTRA_CA_CERTS is enumerable. Replacing it drops OpenSSL roots.
  if (current.length <= tls.getCACertificates("extra").length) return;
  const known = new Set(current.map(certificateIdentity));
  // oxlint-disable-next-line effecttsgo/global-date -- TLS setup runs synchronously at the outbound fetch boundary.
  const now = Date.now();
  // An expired issuer in the trust store can shadow a valid chain sent by the server.
  const added: string[] = [];
  for (const cert of tls.getCACertificates("system")) {
    const identity = certificateIdentity(cert);
    if (known.has(identity)) continue;
    known.add(identity);
    if (new NodeCrypto.X509Certificate(cert).validToDate.getTime() > now) {
      added.push(cert);
    }
  }
  if (added.length === 0) return;
  tls.setDefaultCACertificates([...current, ...added]);
}

/**
 * Node's 250 ms Happy Eyeballs attempt timeout abandons a working-but-slow IPv4
 * connect when IPv6 is advertised but unroutable, which broke the ACP registry
 * fetch. A larger `--network-family-autoselection-attempt-timeout` still wins.
 */
export function extendConnectionAttemptTimeout(): void {
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(
    Math.max(NodeNet.getDefaultAutoSelectFamilyAttemptTimeout(), 1_000),
  );
}

let outboundHttpPrepared = false;

/** Configures outbound HTTP/1.1 fetch and OS CA trust once per process. */
export function prepareOutboundHttp(): void {
  if (outboundHttpPrepared) return;
  extendConnectionAttemptTimeout();
  keepOutboundFetchOnHttp1();
  trustSystemCertificates();
  outboundHttpPrepared = true;
}

/** Runs outbound HTTP/TLS setup lazily on the first non-loopback or HTTPS request. */
export function prepareOutboundHttpForInput(
  input: Parameters<typeof globalThis.fetch>[0],
  prepare: () => void = prepareOutboundHttp,
): void {
  if (!isLoopbackPlainHttpUrl(fetchInputUrl(input))) {
    prepare();
  }
}

const defaultOutboundFetches = new WeakSet<typeof globalThis.fetch>();

/** Whether `fetch` is the process default (`globalThis.fetch` or `createOutboundFetch()`) rather than an override. */
export function isDefaultOutboundFetch(fetch: typeof globalThis.fetch | undefined): boolean {
  return fetch === undefined || fetch === globalThis.fetch || defaultOutboundFetches.has(fetch);
}

/** Fetch wrapper that defers outbound HTTP/TLS setup until a non-loopback or HTTPS request runs. */
export function createOutboundFetch(
  prepare: () => void = prepareOutboundHttp,
  baseFetch?: typeof globalThis.fetch,
): typeof globalThis.fetch {
  const outboundFetch: typeof globalThis.fetch = (input, init) => {
    prepareOutboundHttpForInput(input, prepare);
    return (baseFetch ?? globalThis.fetch)(input, init);
  };
  if (prepare === prepareOutboundHttp && baseFetch === undefined) {
    defaultOutboundFetches.add(outboundFetch);
  }
  return outboundFetch;
}
