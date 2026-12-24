import { describe, expect, it } from "vite-plus/test";

import { resolveLinkTarget } from "./browserLinkTarget";

const NO_MODIFIER = { metaKey: false, ctrlKey: false } as const;

describe("resolveLinkTarget", () => {
  it("opens unreachable localhost links in the app browser when available", () => {
    expect(
      resolveLinkTarget({
        url: "http://localhost:8080/report",
        event: NO_MODIFIER,
        preference: "system",
        canOpenInApp: true,
        canOpenInSystemBrowser: false,
      }),
    ).toBe("app");
    expect(
      resolveLinkTarget({
        url: "http://localhost:8080/report",
        event: { metaKey: true, ctrlKey: false },
        preference: "system",
        canOpenInApp: true,
        canOpenInSystemBrowser: false,
      }),
    ).toBe("system");
    expect(
      resolveLinkTarget({
        url: "http://localhost:8080/report",
        event: NO_MODIFIER,
        preference: "system",
        canOpenInApp: false,
        canOpenInSystemBrowser: false,
      }),
    ).toBe("system");
    expect(
      resolveLinkTarget({
        url: "https://example.com/",
        event: NO_MODIFIER,
        preference: "system",
        canOpenInApp: true,
        canOpenInSystemBrowser: true,
      }),
    ).toBe("system");
  });
});
