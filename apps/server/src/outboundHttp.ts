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

// Node 22.16-22.18 and 23 lack setDefaultCACertificates, so each dispatcher needs the OS roots.
let fallbackTls: Pick<NodeTls.ConnectionOptions, "ca"> = {};

/** Use fetch's proxy and certificate settings. Only direct connections use a custom lookup. */
export function makeOutboundDispatcher(
  undici: typeof Undici,
<<<<<<< origin/main
  {
    lookup,
    ...options
  }: {
    lookup?: NodeNet.LookupFunction;
    allowH2?: boolean;
    keepAliveTimeout?: number;
  } = {},
=======
  options: Pick<Undici.EnvHttpProxyAgent.Options, "connect"> = {},
>>>>>>> upstream/main
  // Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
  proxy: Undici.EnvHttpProxyAgent.Options | undefined = undici.getGlobalDispatcher().constructor
    .name === "EnvHttpProxyAgent"
    ? {}
    : undefined,
): Undici.Dispatcher {
  const agent = { allowH2: false, ...options, connect: { ...fallbackTls, lookup } };
  return proxy === undefined
    ? new undici.Agent(agent)
    : new undici.EnvHttpProxyAgent({
        proxyTls: fallbackTls,
        requestTls: fallbackTls,
        ...proxy,
        ...agent,
        // ProxyAgent's connector forces h2 and ignores allowH2; replace it for HTTPS proxies.
<<<<<<< origin/main
        clientFactory: (origin) =>
          new undici.Pool(origin, { allowH2: false, connect: proxy.proxyTls ?? fallbackTls }),
=======
        clientFactory: (origin) => new undici.Pool(origin, { allowH2: false, connect: {} }),
>>>>>>> upstream/main
      });
}

/** Preserves the EnvHttpProxyAgent installed by --use-env-proxy / NODE_USE_ENV_PROXY. */
export function installHttp1FetchDispatcher(): void {
  const undici = loadUndici();
  undici.setGlobalDispatcher(makeOutboundDispatcher(undici));
}

/** Avoids uncaught idle-timeout errors on h2 streams (https://github.com/nodejs/undici/issues/5936). */
export function keepOutboundFetchOnHttp1(): void {
  if (builtinFetchUsesHttp2(process.versions.undici)) installHttp1FetchDispatcher();
  else if (legacyGlobalDispatcher() !== undefined) loadUndici();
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

/** Add the OS roots that a corporate proxy or private server may rely on. */
export function trustSystemCertificates(tls: CaStore = NodeTls): void {
  const current = tls.getCACertificates("default");
  // With --use-openssl-ca only NODE_EXTRA_CA_CERTS is enumerable. Replacing it drops OpenSSL roots.
  if (current.length <= tls.getCACertificates("extra").length) return;
  const known = new Set(current);
  // oxlint-disable-next-line effecttsgo/global-date -- TLS is configured before the CLI runtime starts.
  const now = Date.now();
  // An expired issuer in the trust store can shadow a valid chain sent by the server.
  const added = tls
    .getCACertificates("system")
    .filter(
      (cert) =>
        !known.has(cert) && new NodeCrypto.X509Certificate(cert).validToDate.getTime() > now,
    );
  if (added.length === 0) return;
<<<<<<< origin/main
  const ca = [...current, ...added];
  if (tls.setDefaultCACertificates) {
    tls.setDefaultCACertificates(ca);
    return;
  }
  fallbackTls = { ca };
  installHttp1FetchDispatcher();
=======
  tls.setDefaultCACertificates([...current, ...added]);
>>>>>>> upstream/main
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
