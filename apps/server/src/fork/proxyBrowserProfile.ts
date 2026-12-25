import type { BrowserProfile } from "@t3tools/contracts/browserProfile";
import {
  BUILTIN_BROWSER_HOST_ID,
  isExternalBrowserTabId,
} from "@t3tools/contracts/externalBrowser";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

const SERVER_ENV = "T3CODE_BROWSER_PROXY_PROFILE_SERVER";
const NAME_ENV = "T3CODE_BROWSER_PROXY_PROFILE_NAME";

/** Tabs keep this id, so it must still be refused once the proxy is no longer configured. */
export const PROXY_BROWSER_PROFILE_ID = "server-proxy";

export const PROXY_BROWSER_PROFILE_NOTE =
  "Loads pages through a proxy instead of this server's network. Use it for a site that rejects this server's network, such as one that repeats its human check.";

export interface ProxyBrowserProfile {
  readonly profile: BrowserProfile;
  /** Such as `socks5://127.0.0.1:1055`. */
  readonly server: string;
}

/** The browser profile whose pages load through the proxy the server's environment names. */
export const proxyBrowserProfile = (
  env: Readonly<Record<string, string | undefined>>,
): ProxyBrowserProfile | undefined => {
  const server = env[SERVER_ENV]?.trim();
  if (!server) return undefined;
  const name = env[NAME_ENV]?.trim() || "Proxy";
  return { profile: { id: PROXY_BROWSER_PROFILE_ID, name, kind: "persistent" }, server };
};

/** Chrome's arguments for a profile. Nothing the proxy profile loads may use the server's network. */
export const proxyBrowserArgs = (
  proxy: ProxyBrowserProfile | undefined,
  profileId: string,
): ReadonlyArray<string> => {
  if (profileId !== PROXY_BROWSER_PROFILE_ID) return [];
  if (proxy === undefined) throw new Error("This tab's proxy is no longer configured.");
  return [
    // Playwright's own proxy option would send localhost through the proxy too.
    `--proxy-server=${proxy.server}`,
    // The proxy resolves names. Without this, Chrome's prefetches still ask the server's DNS.
    `--host-resolver-rules=${[
      "MAP * ~NOTFOUND",
      ...["localhost", "*.localhost", "127.*", "::1", new URL(proxy.server).hostname].map(
        (host) => `EXCLUDE ${host}`,
      ),
    ].join(", ")}`,
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  ];
};

const names = (proxy: ProxyBrowserProfile | undefined, requested: string | undefined) =>
  proxy !== undefined &&
  requested !== undefined &&
  (requested === proxy.profile.id || requested.toLowerCase() === proxy.profile.name.toLowerCase());

/** Whether reusing a tab would load the page through the other network than the one asked for. */
export const wrongNetworkTab = (
  proxy: ProxyBrowserProfile | undefined,
  requested: string | undefined,
  tab: { readonly profileId: string | undefined },
) =>
  requested !== undefined &&
  names(proxy, requested) !== (tab.profileId === PROXY_BROWSER_PROFILE_ID);

/** The browser for `preview_open`. Only the built-in preview has the proxy profile. */
export const proxyProfileHostId = Effect.fn("proxyProfileHostId")(function* (input: {
  readonly profileId?: string | undefined;
  readonly tabId?: string | undefined;
  readonly browserHostId?: string | undefined;
}) {
  const { profileId, tabId, browserHostId } = input;
  const proxy = proxyBrowserProfile(yield* HostProcess.Environment);
  if (!names(proxy, profileId)) return browserHostId;
  if (
    (browserHostId ?? BUILTIN_BROWSER_HOST_ID) !== BUILTIN_BROWSER_HOST_ID ||
    (tabId !== undefined && isExternalBrowserTabId(tabId))
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Profile "${profileId}" exists only in T3's built-in preview. Omit browserHostId and tabId.`,
    });
  }
  return BUILTIN_BROWSER_HOST_ID;
});
