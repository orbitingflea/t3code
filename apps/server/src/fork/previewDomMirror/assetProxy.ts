// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Random grant keys, DNS lookups, LRU TTL timestamps, and grant grace timers run outside Effect fibers.
import * as NodeCrypto from "node:crypto";
import * as NodeDnsPromises from "node:dns/promises";

import { rewriteCssUrls } from "@t3tools/shared/fork/previewDomMirror/cssUrls";
import { isLocalLoopbackHost, normalizeHostname } from "@t3tools/shared/hostClassification";
import type { Page } from "playwright-core";

import { isBlockedPortProxyPath } from "../builtinProxy/proxyPolicy.ts";
import {
  forwardLoopbackHttpRequest,
  matchLoopbackRoute,
  type LoopbackRouteMatch,
  type LoopbackRouter,
} from "../previewLoopbackRouting.ts";

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 12_000;
const MAX_ITEM_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 250;
const MAX_CACHE_BYTES = 40 * 1024 * 1024;
const CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_GRANT_GRACE_MS = 5 * 60_000;
const MAX_INFLIGHT_PER_GRANT = 16;

const ASSET_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const ALLOWED_FONT_MIMES = new Set([
  "application/font-woff",
  "application/font-woff2",
  "application/x-font-woff",
  "application/x-font-ttf",
  "application/x-font-truetype",
  "application/x-font-opentype",
  "application/vnd.ms-fontobject",
  "application/font-sfnt",
]);

const FONT_EXT_TO_MIME: Record<string, string> = {
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
};

export interface MirrorAssetResponse {
  readonly status: number;
  readonly body: Uint8Array;
  readonly headers: Readonly<Record<string, string>>;
}

export interface MirrorAssetError {
  readonly status: number;
  readonly message: string;
}

export type MirrorAssetResult =
  | { readonly ok: true; readonly asset: MirrorAssetResponse }
  | { readonly ok: false; readonly error: MirrorAssetError };

interface CacheEntry {
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly at: number;
  readonly hopUrls: ReadonlyArray<string>;
}

interface GrantRecord {
  readonly key: string;
  readonly sessionId: string;
  readonly page: Page;
  readonly profileScope: string;
  sockets: number;
  graceTimer: ReturnType<typeof setTimeout> | null;
  inflight: number;
  readonly waiters: Array<() => void>;
}

export interface AssetProxyOptions {
  readonly loopbackRouter: LoopbackRouter;
  readonly serverPort: number;
  readonly blockedPorts: ReadonlySet<number>;
  readonly grantGraceMs?: number;
  readonly lookupHost?: (hostname: string) => Promise<ReadonlyArray<string>>;
}

function normalizeAllowedMime(rawContentType: string | undefined, pathname: string): string | null {
  const mime = (rawContentType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mime === "text/css") return "text/css";
  if (mime.startsWith("image/")) return mime;
  if (mime.startsWith("font/")) return mime;
  if (ALLOWED_FONT_MIMES.has(mime)) return mime;
  if (mime === "application/octet-stream" || mime === "") {
    const lowerPath = pathname.toLowerCase();
    for (const [ext, inferred] of Object.entries(FONT_EXT_TO_MIME)) {
      if (lowerPath.endsWith(ext)) return inferred;
    }
  }
  return null;
}

function defaultPortForUrl(url: URL): number {
  if (url.port.length > 0) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

function parseIpv4Octets(host: string): readonly [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseIpv6Hextets(host: string): readonly number[] | null {
  if (!host.includes(":")) return null;
  let work = host;
  const lastColon = work.lastIndexOf(":");
  const tail = work.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4Octets(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves[1] ? halves[1].split(":") : [];
  if ([...head, ...rest].some((part) => !/^[\da-f]{1,4}$/i.test(part))) return null;
  const missing = 8 - head.length - rest.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  return [...head, ...Array.from({ length: missing }, () => "0"), ...rest].map((part) =>
    Number.parseInt(part, 16),
  );
}

function isLoopbackOrUnspecifiedIpv4(octets: readonly [number, number, number, number]): boolean {
  return octets[0] === 127 || octets[0] === 0;
}

// Covers loopback, unspecified (0.0.0.0/8, ::), *.localhost, and IPv4-mapped/compatible IPv6 aliases
// that Linux/macOS route back to the host's loopback listeners.
function isLoopbackOrUnspecifiedHost(host: string): boolean {
  const normalized = normalizeHostname(host);
  const withoutZone = normalized.split("%", 1)[0] ?? "";
  if (
    withoutZone === "localhost" ||
    withoutZone.endsWith(".localhost") ||
    isLocalLoopbackHost(withoutZone)
  ) {
    return true;
  }
  const v4 = parseIpv4Octets(withoutZone);
  if (v4) {
    return isLoopbackOrUnspecifiedIpv4(v4);
  }
  const v6 = parseIpv6Hextets(withoutZone);
  if (!v6) return false;
  const allZeroPrefix5 = v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0;
  if (allZeroPrefix5 && v6[5] === 0 && v6[6] === 0 && (v6[7] === 0 || v6[7] === 1)) {
    return true;
  }
  if (allZeroPrefix5 && (v6[5] === 0xffff || v6[5] === 0)) {
    return isLoopbackOrUnspecifiedIpv4([v6[6]! >>> 8, v6[6]! & 0xff, v6[7]! >>> 8, v6[7]! & 0xff]);
  }
  if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0xffff && v6[5] === 0) {
    return isLoopbackOrUnspecifiedIpv4([v6[6]! >>> 8, v6[6]! & 0xff, v6[7]! >>> 8, v6[7]! & 0xff]);
  }
  return false;
}

function isLiteralIpHost(host: string): boolean {
  const normalized = normalizeHostname(host);
  const withoutZone = normalized.split("%", 1)[0] ?? "";
  return parseIpv4Octets(withoutZone) !== null || parseIpv6Hextets(withoutZone) !== null;
}

function securityHeaders(contentType: string, cacheable: boolean): Record<string, string> {
  return {
    "content-type": contentType,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "cross-origin",
    "access-control-allow-origin": "*",
    "content-security-policy": ASSET_CSP,
    "cache-control": cacheable ? "private, max-age=300" : "no-store",
  };
}

function rewriteProxiedCss(cssText: string, baseUrl: string): string {
  return rewriteCssUrls(cssText, (rawUrl) => {
    const trimmed = rawUrl.trim();
    if (
      !trimmed ||
      trimmed.startsWith("data:") ||
      trimmed.startsWith("blob:") ||
      trimmed.startsWith("#")
    ) {
      return null;
    }
    try {
      const abs = new URL(trimmed, baseUrl).href;
      if (!abs.startsWith("http://") && !abs.startsWith("https://")) return null;
      return `?u=${encodeURIComponent(abs)}`;
    } catch {
      return null;
    }
  });
}

export interface AssetProxy {
  readonly acquireGrant: (sessionId: string, page: Page, profileScope: string) => string;
  readonly releaseSocket: (key: string) => void;
  readonly revokeSession: (sessionId: string) => void;
  readonly hasSessionGrants: (sessionId: string) => boolean;
  readonly onSessionGrantsEmpty: (sessionId: string, listener: () => void) => () => void;
  readonly revokePage: (page: Page) => void;
  readonly clearProfileCache: (profileScope?: string) => void;
  readonly fetchAsset: (
    key: string,
    rawUrl: string,
    acceptHeader?: string,
  ) => Promise<MirrorAssetResult>;
  readonly dispose: () => void;
}

export function createAssetProxy(options: AssetProxyOptions): AssetProxy {
  const grantGraceMs = options.grantGraceMs ?? DEFAULT_GRANT_GRACE_MS;
  const lookupHost =
    options.lookupHost ??
    (async (hostname: string): Promise<ReadonlyArray<string>> => {
      const records = await NodeDnsPromises.lookup(hostname, { all: true });
      return records.map((record) => record.address);
    });
  const grantsByKey = new Map<string, GrantRecord>();
  const grantsBySessionPage = new Map<string, Map<Page, GrantRecord>>();
  const sessionEmptyListeners = new Map<string, Set<() => void>>();
  const cache = new Map<string, CacheEntry>();
  let cacheBytes = 0;

  const notifySessionEmpty = (sessionId: string) => {
    const listeners = sessionEmptyListeners.get(sessionId);
    if (!listeners) return;
    sessionEmptyListeners.delete(sessionId);
    for (const listener of listeners) {
      listener();
    }
  };

  const deleteGrant = (grant: GrantRecord) => {
    if (grant.graceTimer !== null) {
      clearTimeout(grant.graceTimer);
      grant.graceTimer = null;
    }
    grantsByKey.delete(grant.key);
    const byPage = grantsBySessionPage.get(grant.sessionId);
    if (byPage) {
      if (byPage.get(grant.page) === grant) byPage.delete(grant.page);
      if (byPage.size === 0) {
        grantsBySessionPage.delete(grant.sessionId);
        notifySessionEmpty(grant.sessionId);
      }
    }
    while (grant.waiters.length > 0) {
      const wake = grant.waiters.shift();
      wake?.();
    }
  };

  const cacheGet = (cacheKey: string): CacheEntry | null => {
    const hit = cache.get(cacheKey);
    if (!hit) return null;
    if (Date.now() - hit.at > CACHE_TTL_MS) {
      cache.delete(cacheKey);
      cacheBytes -= hit.body.byteLength;
      return null;
    }
    cache.delete(cacheKey);
    cache.set(cacheKey, hit);
    return hit;
  };

  const cacheSet = (cacheKey: string, entry: CacheEntry) => {
    if (entry.body.byteLength > MAX_ITEM_BYTES) return;
    const prev = cache.get(cacheKey);
    if (prev) {
      cache.delete(cacheKey);
      cacheBytes -= prev.body.byteLength;
    }
    cache.set(cacheKey, entry);
    cacheBytes += entry.body.byteLength;
    while (cache.size > MAX_CACHE_ENTRIES || cacheBytes > MAX_CACHE_BYTES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest) cacheBytes -= oldest.body.byteLength;
    }
  };

  const acquireGrant = (sessionId: string, page: Page, profileScope: string): string => {
    let byPage = grantsBySessionPage.get(sessionId);
    if (!byPage) {
      byPage = new Map();
      grantsBySessionPage.set(sessionId, byPage);
    }
    const existing = byPage.get(page);
    if (existing) {
      if (existing.graceTimer !== null) {
        clearTimeout(existing.graceTimer);
        existing.graceTimer = null;
      }
      existing.sockets += 1;
      return existing.key;
    }
    const key = NodeCrypto.randomBytes(32).toString("hex");
    const record: GrantRecord = {
      key,
      sessionId,
      page,
      profileScope,
      sockets: 1,
      graceTimer: null,
      inflight: 0,
      waiters: [],
    };
    grantsByKey.set(key, record);
    byPage.set(page, record);
    return key;
  };

  const releaseSocket = (key: string) => {
    const grant = grantsByKey.get(key);
    if (!grant) return;
    grant.sockets = Math.max(0, grant.sockets - 1);
    if (grant.sockets === 0 && grant.graceTimer === null) {
      grant.graceTimer = setTimeout(() => {
        grant.graceTimer = null;
        if (grant.sockets === 0) deleteGrant(grant);
      }, grantGraceMs);
    }
  };

  const revokeSession = (sessionId: string) => {
    const byPage = grantsBySessionPage.get(sessionId);
    if (!byPage) return;
    for (const grant of byPage.values()) {
      deleteGrant(grant);
    }
  };

  const hasSessionGrants = (sessionId: string): boolean => {
    const byPage = grantsBySessionPage.get(sessionId);
    return byPage !== undefined && byPage.size > 0;
  };

  const onSessionGrantsEmpty = (sessionId: string, listener: () => void): (() => void) => {
    let listeners = sessionEmptyListeners.get(sessionId);
    if (!listeners) {
      listeners = new Set();
      sessionEmptyListeners.set(sessionId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = sessionEmptyListeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) sessionEmptyListeners.delete(sessionId);
    };
  };

  const revokePage = (page: Page) => {
    for (const grant of grantsByKey.values()) {
      if (grant.page === page) deleteGrant(grant);
    }
  };

  const clearProfileCache = (profileScope?: string) => {
    if (profileScope === undefined) {
      cache.clear();
      cacheBytes = 0;
      return;
    }
    const prefix = `${profileScope}\0`;
    for (const [k, entry] of cache.entries()) {
      if (k.startsWith(prefix)) {
        cache.delete(k);
        cacheBytes -= entry.body.byteLength;
      }
    }
  };

  const withGrantSlot = async <T>(grant: GrantRecord, fn: () => Promise<T>): Promise<T> => {
    while (grant.inflight >= MAX_INFLIGHT_PER_GRANT) {
      if (!grantsByKey.has(grant.key)) {
        throw new Error("grant_revoked");
      }
      await new Promise<void>((resolve) => grant.waiters.push(resolve));
    }
    if (!grantsByKey.has(grant.key)) {
      throw new Error("grant_revoked");
    }
    grant.inflight += 1;
    try {
      return await fn();
    } finally {
      grant.inflight -= 1;
      const next = grant.waiters.shift();
      next?.();
    }
  };

  const isRestrictedLoopbackTarget = (hopUrl: URL): boolean => {
    const port = defaultPortForUrl(hopUrl);
    return (
      (options.serverPort > 0 && port === options.serverPort) ||
      options.blockedPorts.has(port) ||
      isBlockedPortProxyPath(hopUrl.pathname)
    );
  };

  const resolveLoopbackHost = async (
    hostname: string,
  ): Promise<"loopback" | "external" | "error"> => {
    if (isLoopbackOrUnspecifiedHost(hostname)) return "loopback";
    if (isLiteralIpHost(hostname)) return "external";
    const normalized = normalizeHostname(hostname);
    if (!normalized) return "error";
    try {
      const addresses = await lookupHost(normalized);
      if (addresses.length === 0) return "error";
      return addresses.some((addr) => isLoopbackOrUnspecifiedHost(addr)) ? "loopback" : "external";
    } catch {
      return "error";
    }
  };

  const authorizeAssetHop = async (
    hopUrl: URL,
    pageUrl: string,
  ): Promise<
    | { readonly ok: true; readonly routeMatch: LoopbackRouteMatch }
    | { readonly ok: false; readonly error: MirrorAssetError }
  > => {
    if (hopUrl.protocol !== "http:" && hopUrl.protocol !== "https:") {
      return { ok: false, error: { status: 400, message: "Unsupported URL scheme" } };
    }
    const routeMatch = matchLoopbackRoute(options.loopbackRouter.rules, hopUrl.href, {
      method: "GET",
      referer:
        pageUrl.startsWith("http://") || pageUrl.startsWith("https://") ? pageUrl : undefined,
      pageUrl,
      isTopLevelDocument: false,
    });
    if (routeMatch._tag === "Forbidden") {
      return { ok: false, error: { status: 403, message: "Forbidden" } };
    }
    if (routeMatch._tag === "Bypass" && isRestrictedLoopbackTarget(hopUrl)) {
      const targetKind = await resolveLoopbackHost(hopUrl.hostname);
      if (targetKind === "loopback") {
        return { ok: false, error: { status: 403, message: "Forbidden" } };
      }
      if (targetKind === "error") {
        return { ok: false, error: { status: 502, message: "Asset fetch failed" } };
      }
    }
    return { ok: true, routeMatch };
  };

  type TabAssetFetchResult =
    | {
        readonly ok: true;
        readonly asset: MirrorAssetResponse;
        readonly hopUrls: ReadonlyArray<string>;
      }
    | { readonly ok: false; readonly error: MirrorAssetError };

  const fetchTabAsset = async (
    grant: GrantRecord,
    initialUrl: URL,
    acceptHeader?: string,
  ): Promise<TabAssetFetchResult> => {
    const { page } = grant;
    if (page.isClosed()) {
      return { ok: false, error: { status: 404, message: "Tab closed" } };
    }
    const pageUrl = page.url();
    const userAgent = await page
      .evaluate(() => navigator.userAgent)
      .catch(
        () => "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36",
      );

    let hopUrl = initialUrl;
    const hopUrls: string[] = [];

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!grantsByKey.has(grant.key) || page.isClosed()) {
        return { ok: false, error: { status: 404, message: "Grant expired" } };
      }
      const auth = await authorizeAssetHop(hopUrl, pageUrl);
      if (!auth.ok) {
        return auth;
      }
      const { routeMatch } = auth;
      hopUrls.push(hopUrl.href);

      let status: number;
      let contentTypeHeader: string | undefined;
      let locationHeader: string | undefined;
      let body: Uint8Array;

      if (routeMatch._tag === "Forward") {
        const context = page.context();
        const cookies =
          typeof context.cookies === "function"
            ? await context.cookies([hopUrl.href]).catch(() => [])
            : [];
        const cookieHeader =
          cookies.length > 0 ? cookies.map((c) => `${c.name}=${c.value}`).join("; ") : undefined;
        const headers: Record<string, string> = {
          accept: acceptHeader || "*/*",
          "accept-encoding": "identity",
          "user-agent": userAgent,
          "x-forwarded-host": routeMatch.publicHost,
          "x-forwarded-proto": routeMatch.publicProtocol,
        };
        if (pageUrl.startsWith("http://") || pageUrl.startsWith("https://")) {
          headers.referer = pageUrl;
        }
        if (cookieHeader) headers.cookie = cookieHeader;

        let forwarded;
        try {
          forwarded = await forwardLoopbackHttpRequest({
            targetUrl: routeMatch.targetUrl,
            method: "GET",
            headers,
            body: null,
            upstreamOrigin: routeMatch.rule.upstreamOrigin,
            publicOrigin: routeMatch.publicOrigin,
            timeoutMs: FETCH_TIMEOUT_MS,
            maxResponseBytes: MAX_ITEM_BYTES,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const statusCode = message.includes("exceeded size limit") ? 413 : 502;
          return { ok: false, error: { status: statusCode, message: "Asset fetch failed" } };
        }
        status = forwarded.status;
        for (const h of forwarded.headers) {
          const lower = h.name.toLowerCase();
          if (lower === "content-type") contentTypeHeader = h.value;
          else if (lower === "location") locationHeader = h.value;
        }
        body = forwarded.body;
      } else {
        const headers: Record<string, string> = {
          Accept: acceptHeader || "*/*",
          "User-Agent": userAgent,
        };
        if (pageUrl.startsWith("http://") || pageUrl.startsWith("https://")) {
          headers.Referer = pageUrl;
        }

        let apiRes;
        try {
          apiRes = await page.context().request.get(hopUrl.href, {
            headers,
            timeout: FETCH_TIMEOUT_MS,
            maxRedirects: 0,
          });
        } catch {
          return { ok: false, error: { status: 502, message: "Asset fetch failed" } };
        }
        status = apiRes.status();
        const resHeaders = apiRes.headers();
        contentTypeHeader = resHeaders["content-type"];
        locationHeader = resHeaders.location;

        const declaredLength = Number(resHeaders["content-length"]);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_ITEM_BYTES) {
          return { ok: false, error: { status: 413, message: "Asset too large" } };
        }

        try {
          body = await apiRes.body();
        } catch {
          return { ok: false, error: { status: 502, message: "Asset read failed" } };
        }
        if (body.byteLength > MAX_ITEM_BYTES) {
          return { ok: false, error: { status: 413, message: "Asset too large" } };
        }
      }

      if (status >= 300 && status < 400 && locationHeader) {
        if (hop === MAX_REDIRECTS) {
          return { ok: false, error: { status: 502, message: "Too many redirects" } };
        }
        const nextUrl = URL.parse(locationHeader, hopUrl.href);
        if (!nextUrl) {
          return { ok: false, error: { status: 502, message: "Invalid redirect" } };
        }
        hopUrl = nextUrl;
        continue;
      }

      if (status < 200 || status >= 300) {
        return {
          ok: true,
          hopUrls,
          asset: {
            status,
            body: new Uint8Array(0),
            headers: securityHeaders("text/plain; charset=utf-8", false),
          },
        };
      }

      const safeMime = normalizeAllowedMime(contentTypeHeader, hopUrl.pathname);
      if (!safeMime) {
        return { ok: false, error: { status: 415, message: "Unsupported Media Type" } };
      }

      let finalBody = body;
      let finalContentType = safeMime;
      if (safeMime === "text/css") {
        const decoded = Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("utf8");
        const rewritten = rewriteProxiedCss(decoded, hopUrl.href);
        finalBody = Buffer.from(rewritten, "utf8");
        finalContentType = "text/css; charset=utf-8";
      }

      if (finalBody.byteLength > MAX_ITEM_BYTES) {
        return { ok: false, error: { status: 413, message: "Asset too large" } };
      }

      return {
        ok: true,
        hopUrls,
        asset: {
          status: 200,
          body: finalBody,
          headers: securityHeaders(finalContentType, true),
        },
      };
    }

    return { ok: false, error: { status: 502, message: "Too many redirects" } };
  };

  const fetchAsset = async (
    key: string,
    rawUrl: string,
    acceptHeader?: string,
  ): Promise<MirrorAssetResult> => {
    const grant = grantsByKey.get(key);
    if (!grant) {
      return { ok: false, error: { status: 404, message: "Not Found" } };
    }
    if (grant.page.isClosed()) {
      return { ok: false, error: { status: 404, message: "Tab closed" } };
    }
    const parsed = URL.parse(rawUrl);
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      return { ok: false, error: { status: 400, message: "Invalid URL" } };
    }

    const pageUrl = grant.page.url();
    const initialAuth = await authorizeAssetHop(parsed, pageUrl);
    if (!initialAuth.ok) {
      return initialAuth;
    }

    const cacheKey = `${grant.profileScope}\0${parsed.href}`;
    const cached = cacheGet(cacheKey);
    if (cached) {
      for (const hopHref of cached.hopUrls) {
        if (hopHref === parsed.href) continue;
        const hopParsed = URL.parse(hopHref);
        if (!hopParsed) {
          return { ok: false, error: { status: 403, message: "Forbidden" } };
        }
        const hopAuth = await authorizeAssetHop(hopParsed, pageUrl);
        if (!hopAuth.ok) {
          return hopAuth;
        }
      }
      return {
        ok: true,
        asset: {
          status: 200,
          body: cached.body,
          headers: securityHeaders(cached.contentType, true),
        },
      };
    }

    try {
      const result = await withGrantSlot(grant, () => fetchTabAsset(grant, parsed, acceptHeader));
      if (result.ok && result.asset.status === 200) {
        cacheSet(cacheKey, {
          body: result.asset.body,
          contentType: result.asset.headers["content-type"] ?? "application/octet-stream",
          at: Date.now(),
          hopUrls: result.hopUrls,
        });
      }
      return result.ok ? { ok: true, asset: result.asset } : result;
    } catch {
      return { ok: false, error: { status: 404, message: "Grant expired" } };
    }
  };

  const dispose = () => {
    for (const grant of grantsByKey.values()) {
      deleteGrant(grant);
    }
    for (const sessionId of sessionEmptyListeners.keys()) {
      notifySessionEmpty(sessionId);
    }
    cache.clear();
    cacheBytes = 0;
  };

  return {
    acquireGrant,
    releaseSocket,
    revokeSession,
    hasSessionGrants,
    onSessionGrantsEmpty,
    revokePage,
    clearProfileCache,
    fetchAsset,
    dispose,
  };
}
