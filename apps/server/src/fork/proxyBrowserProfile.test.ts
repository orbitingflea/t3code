import { expect, it } from "@effect/vitest";
import { BUILTIN_BROWSER_HOST_ID } from "@t3tools/contracts/externalBrowser";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import {
  PROXY_BROWSER_PROFILE_ID,
  proxyBrowserArgs,
  proxyBrowserProfile,
  proxyProfileHostId,
  wrongNetworkTab,
} from "./proxyBrowserProfile.ts";

const ENV = {
  T3CODE_BROWSER_PROXY_PROFILE_SERVER: "socks5://127.0.0.1:1055",
  T3CODE_BROWSER_PROXY_PROFILE_NAME: "Home network",
};
const proxy = proxyBrowserProfile(ENV);

it("refuses a proxy tab once no proxy is configured", () => {
  const removed = proxyBrowserProfile({});
  expect(() => proxyBrowserArgs(removed, PROXY_BROWSER_PROFILE_ID)).toThrow("no longer configured");
  expect(proxyBrowserArgs(removed, "default")).toEqual([]);
  expect(proxyBrowserArgs(proxy, "default")).toEqual([]);
});

it("reuses only a tab on the network the agent asked for", () => {
  const proxied = { profileId: PROXY_BROWSER_PROFILE_ID };
  const direct = { profileId: undefined };
  expect(wrongNetworkTab(proxy, "home network", direct)).toBe(true);
  expect(wrongNetworkTab(proxy, "default", proxied)).toBe(true);
  expect(wrongNetworkTab(proxy, PROXY_BROWSER_PROFILE_ID, proxied)).toBe(false);
  expect(wrongNetworkTab(proxy, "default", direct)).toBe(false);
  expect(wrongNetworkTab(proxy, undefined, proxied)).toBe(false);
});

it.effect("opens the proxy profile only in the built-in preview", () =>
  Effect.gen(function* () {
    const profileId = "Home network";
    expect(yield* proxyProfileHostId({ profileId })).toBe(BUILTIN_BROWSER_HOST_ID);
    expect(yield* proxyProfileHostId({ profileId: "default" })).toBeUndefined();
    const refused = yield* proxyProfileHostId({ profileId, browserHostId: "chrome" }).pipe(
      Effect.flip,
    );
    expect(refused.code).toBe("invalid_request");
  }).pipe(Effect.provideService(HostProcess.Environment, ENV)),
);
