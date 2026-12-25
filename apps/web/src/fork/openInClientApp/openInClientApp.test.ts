import { describe, expect, it } from "vite-plus/test";

import {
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
    expect(clientAppTargetsForBrowser(androidUa).map((target) => target.id)).toEqual([
      "android-nitro",
      "android-mobile",
    ]);
  });

  it("allows reachable origins and rejects loopback origins", () => {
    expect(canOpenCurrentOriginInClientApp("https://t3.example.com/chat/settings/access")).toBe(
      true,
    );
    expect(canOpenCurrentOriginInClientApp("http://127.0.0.1:6061/settings/access")).toBe(false);
    expect(canOpenCurrentOriginInClientApp("http://localhost:3773/settings/access")).toBe(false);
  });
});
