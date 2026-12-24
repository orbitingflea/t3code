import { readPairingAppLink, resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { describe, expect, it } from "vite-plus/test";

import {
  buildClientAppPairingLink,
  canOpenCurrentOriginInClientApp,
  clientAppTargetsForBrowser,
  isMobileClientBrowser,
} from "./openInClientApp";

describe("openInClientApp", () => {
  it("selects desktop or mobile client targets from the browser user agent", () => {
    const windowsUa =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";
    const macDesktopUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";
    const androidUa =
      "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36";

    expect(isMobileClientBrowser(windowsUa)).toBe(false);
    expect(isMobileClientBrowser(macDesktopUa, 0)).toBe(false);
    expect(isMobileClientBrowser(macDesktopUa, 5)).toBe(true);
    expect(isMobileClientBrowser(androidUa)).toBe(true);
    expect(clientAppTargetsForBrowser(windowsUa).map((target) => target.id)).toEqual(["desktop"]);
    expect(clientAppTargetsForBrowser(macDesktopUa, 5).map((target) => target.id)).toEqual([
      "android-nitro",
      "android-mobile",
    ]);
    expect(clientAppTargetsForBrowser(androidUa).map((target) => target.pairingLabel)).toEqual([
      "T3 Nitro",
      "T3 Mobile",
    ]);
  });

  it("allows reachable origins and rejects loopback origins", () => {
    expect(canOpenCurrentOriginInClientApp("https://t3.example.com/chat/settings/access")).toBe(
      true,
    );
    expect(canOpenCurrentOriginInClientApp("http://127.0.0.1:6061/settings/access")).toBe(false);
    expect(canOpenCurrentOriginInClientApp("http://localhost:3773/settings/access")).toBe(false);
  });

  it("builds valid desktop and Android pairing links from the current origin", () => {
    const href = "https://sandbox.example.com/chat/settings/access";
    const credential = "t3pair_test_token_123";

    const desktopLink = buildClientAppPairingLink("desktop", credential, href);
    expect(desktopLink).not.toBeNull();
    const parsedDesktopPairingUrl = readPairingAppLink(desktopLink!);
    expect(parsedDesktopPairingUrl).toBe(
      "https://sandbox.example.com/pair#token=t3pair_test_token_123",
    );
    expect(resolveRemotePairingTarget({ pairingUrl: parsedDesktopPairingUrl! })).toEqual({
      credential,
      httpBaseUrl: "https://sandbox.example.com/",
      wsBaseUrl: "wss://sandbox.example.com/",
    });

    const nitroLink = buildClientAppPairingLink("android-nitro", credential, href);
    expect(nitroLink).toBe(
      "t3nitro://connections/new?pairingUrl=https%3A%2F%2Fsandbox.example.com%2Fpair%23token%3Dt3pair_test_token_123",
    );
    const mobileLink = buildClientAppPairingLink("android-mobile", credential, href);
    expect(mobileLink).toBe(
      "t3code-preview://connections/new?pairingUrl=https%3A%2F%2Fsandbox.example.com%2Fpair%23token%3Dt3pair_test_token_123",
    );

    const nitroPairingUrl = new URL(nitroLink!).searchParams.get("pairingUrl");
    expect(resolveRemotePairingTarget({ pairingUrl: nitroPairingUrl ?? "" })).toEqual({
      credential,
      httpBaseUrl: "https://sandbox.example.com/",
      wsBaseUrl: "wss://sandbox.example.com/",
    });

    expect(
      buildClientAppPairingLink("desktop", credential, "http://127.0.0.1:3773/settings/access"),
    ).toBeNull();
  });
});
