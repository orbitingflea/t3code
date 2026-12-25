import { describe, expect, it } from "vite-plus/test";

import { canOpenCurrentOriginInClientApp } from "./openInClientApp";

describe("openInClientApp", () => {
  it("allows reachable origins and rejects loopback origins", () => {
    expect(canOpenCurrentOriginInClientApp("https://t3.example.com/chat/settings/access")).toBe(
      true,
    );
    expect(canOpenCurrentOriginInClientApp("http://127.0.0.1:6061/settings/access")).toBe(false);
    expect(canOpenCurrentOriginInClientApp("http://localhost:3773/settings/access")).toBe(false);
  });
});
