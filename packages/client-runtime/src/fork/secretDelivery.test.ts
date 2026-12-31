import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { SecretDeliveryError } from "@t3tools/contracts/fork/secretDelivery";
import { describe, expect, it } from "vite-plus/test";

import {
  isSecretDeliveryGoneError,
  secretDeliveryDisplay,
  secretDeliveryFailureMessage,
  secretDeliveryFields,
  secretDeliveryLink,
  secretDeliveryRemainingMs,
} from "./secretDelivery.ts";

const futureIso = IsoDateTime.make("2026-01-02T00:00:00.000Z");
const nowBefore = Date.parse("2026-01-01T12:00:00.000Z");
const nowAfter = Date.parse("2026-01-02T00:00:01.000Z");

describe("secretDelivery client-runtime helpers", () => {
  it("normalizes single-value and multi-field cards", () => {
    expect(secretDeliveryFields({ label: "API Token", fields: undefined })).toEqual([
      { key: "", label: "API Token", labelDirection: "ltr" },
    ]);
    expect(
      secretDeliveryFields({
        label: "Credentials",
        fields: [{ label: "Username" }, { label: "Password" }],
      }),
    ).toEqual([
      { key: "0", label: "Username", labelDirection: "ltr" },
      { key: "1", label: "Password", labelDirection: "ltr" },
    ]);
  });

  it("derives active, expired, inherited, and unprivileged display states", () => {
    expect(secretDeliveryDisplay({ expiresAt: futureIso }, "local", nowBefore, true)).toEqual({
      kind: "active",
      expiresAtMs: Date.parse(futureIso),
    });
    expect(secretDeliveryDisplay({ expiresAt: futureIso }, "local", nowAfter, true)).toEqual({
      kind: "expired",
      label: "Expired",
    });
    expect(secretDeliveryDisplay({ expiresAt: futureIso }, "inherited", nowBefore, true)).toEqual({
      kind: "unavailable",
      label: "Available in the original thread",
    });
    expect(secretDeliveryDisplay({ expiresAt: futureIso }, "local", nowBefore, false)).toEqual({
      kind: "unavailable",
      label: "Private secret",
    });
    expect(secretDeliveryRemainingMs({ expiresAt: futureIso }, nowBefore)).toBe(12 * 3600 * 1000);
    expect(secretDeliveryRemainingMs({ expiresAt: futureIso }, nowAfter)).toBe(0);
  });

  it("extracts links and classifies expiration errors", () => {
    expect(
      secretDeliveryLink({
        url: "https://console.example.com/tokens",
        reason: "Paste into dashboard",
      }),
    ).toEqual({
      href: "https://console.example.com/tokens",
      host: "console.example.com",
    });
    const expiredErr = new SecretDeliveryError({ reason: "expired" });
    const missingErr = new SecretDeliveryError({ reason: "not_found" });
    const readErr = new SecretDeliveryError({ reason: "read_failed" });
    expect(isSecretDeliveryGoneError(expiredErr)).toBe(true);
    expect(isSecretDeliveryGoneError(missingErr)).toBe(true);
    expect(isSecretDeliveryGoneError(readErr)).toBe(false);
    expect(secretDeliveryFailureMessage(expiredErr)).toBe("This secret has expired.");
    expect(secretDeliveryFailureMessage(missingErr)).toBe("This secret is no longer available.");
  });
});
