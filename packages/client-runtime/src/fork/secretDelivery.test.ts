import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { SecretDeliveryError } from "@t3tools/contracts/fork/secretDelivery";
import * as Cause from "effect/Cause";
import { mSource, type M } from "gt-i18n";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createSecretDeliveryCardController,
  isSecretDeliveryGoneError,
  secretDeliveryCardErrorMessage,
  secretDeliveryDisplay,
  secretDeliveryFailureMessage,
  secretDeliveryFields,
  secretDeliveryLink,
  secretDeliveryPrivacyLabel,
  secretDeliveryPrivacyNote,
  type SecretDeliveryReadAction,
  type SecretDeliveryReadResult,
} from "./secretDelivery.ts";

const futureIso = IsoDateTime.make("2099-01-02T00:00:00.000Z");

describe("secretDelivery client-runtime helpers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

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
    expect(secretDeliveryDisplay({ expiresAt: futureIso }, "local", true, false)).toEqual({
      kind: "active",
      expiresAtMs: Date.parse(futureIso),
    });
    expect(secretDeliveryDisplay({ expiresAt: futureIso }, "local", true, true)).toEqual({
      kind: "expired",
      label: "Expired",
    });
    expect(secretDeliveryDisplay({ expiresAt: futureIso }, "inherited", true, false)).toEqual({
      kind: "unavailable",
      label: "Available in the original thread",
    });
    expect(secretDeliveryDisplay({ expiresAt: futureIso }, "local", false, false)).toEqual({
      kind: "unavailable",
      label: "Private secret",
    });
  });

  it("resolves card copy, display labels, and errors through the provided message resolver", () => {
    const resolve = ((message, values) => `[i18n:${mSource(message, values)}]`) as M;

    expect(secretDeliveryPrivacyLabel(resolve)).toBe("[i18n:Available for 24h]");
    expect(secretDeliveryPrivacyNote(resolve)).toBe(
      "[i18n:Kept out of chat and model context. Available to view or copy for 24 hours.]",
    );
    expect(secretDeliveryDisplay({ expiresAt: futureIso }, "local", true, true, resolve)).toEqual({
      kind: "expired",
      label: "[i18n:Expired]",
    });
    expect(
      secretDeliveryDisplay({ expiresAt: futureIso }, "inherited", true, false, resolve),
    ).toEqual({
      kind: "unavailable",
      label: "[i18n:Available in the original thread]",
    });
    expect(secretDeliveryDisplay({ expiresAt: futureIso }, "local", false, false, resolve)).toEqual(
      {
        kind: "unavailable",
        label: "[i18n:Private secret]",
      },
    );
    expect(
      secretDeliveryFailureMessage(new SecretDeliveryError({ reason: "expired" }), resolve),
    ).toBe("[i18n:This secret has expired.]");
    expect(
      secretDeliveryFailureMessage(new SecretDeliveryError({ reason: "not_found" }), resolve),
    ).toBe("[i18n:This secret is no longer available.]");
    expect(secretDeliveryCardErrorMessage({ kind: "missing_value" }, resolve)).toBe(
      "[i18n:This secret value is missing.]",
    );
    expect(secretDeliveryCardErrorMessage({ kind: "clipboard" }, resolve)).toBe(
      "[i18n:Could not copy to clipboard.]",
    );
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

  it("starts masked clipboard copy synchronously before readSecret resolves and does not cache values", async () => {
    vi.useFakeTimers();
    const controller = createSecretDeliveryCardController({
      expiresAt: futureIso,
      copiedResetMs: 2_000,
    });
    let resolveRead: ((result: SecretDeliveryReadResult) => void) | undefined;
    const readSecret = vi.fn<SecretDeliveryReadAction>(
      () =>
        new Promise<SecretDeliveryReadResult>((resolve) => {
          resolveRead = resolve;
        }),
    );

    const receivedTexts: Array<string | Promise<string | null>> = [];
    const copySecret = vi.fn(async (text: string | Promise<string | null>) => {
      receivedTexts.push(text);
      const value = typeof text === "string" ? text : await text;
      return value === "sk-secret-123";
    });

    const copyPromise = controller.copyField("", readSecret, copySecret);
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(copySecret).toHaveBeenCalledTimes(1);
    expect(receivedTexts[0]).toBeInstanceOf(Promise);
    expect(controller.getSnapshot().loading).toBe(true);

    resolveRead?.({ _tag: "Success", value: { values: { "": "sk-secret-123" } } });
    await copyPromise;

    expect(controller.getSnapshot()).toMatchObject({
      loading: false,
      values: null,
      copiedKey: "",
      error: null,
    });
    expect(controller.getSnapshot().revealedKeys.size).toBe(0);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(controller.getSnapshot().copiedKey).toBeNull();
    controller.dispose();
  });

  it("does not cache values after a failed masked clipboard write and clears errors on retry", async () => {
    const controller = createSecretDeliveryCardController({
      expiresAt: futureIso,
      copiedResetMs: 0,
    });
    const readSecret = vi.fn<SecretDeliveryReadAction>(async () => ({
      _tag: "Success",
      value: { values: { "": "sk-secret-123" } },
    }));

    await controller.copyField("", readSecret, async (text) => {
      await text;
      return false;
    });
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot()).toMatchObject({
      values: null,
      copiedKey: null,
      error: { kind: "clipboard" },
    });

    await controller.copyField("", readSecret, async (text) => {
      await text;
      throw new Error("clipboard denied");
    });
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot()).toMatchObject({
      values: null,
      copiedKey: null,
      error: { kind: "clipboard" },
    });

    await controller.copyField("", readSecret, async (text) => {
      const value = typeof text === "string" ? text : await text;
      return value === "sk-secret-123";
    });
    expect(readSecret).toHaveBeenCalledTimes(3);
    expect(controller.getSnapshot()).toMatchObject({
      values: null,
      copiedKey: "",
      error: null,
    });
    controller.dispose();
  });

  it("clears previous clipboard errors on subsequent copy while revealed and wipes values on hide", async () => {
    const controller = createSecretDeliveryCardController({
      expiresAt: futureIso,
      copiedResetMs: 0,
    });
    const readSecret = vi.fn<SecretDeliveryReadAction>(async () => ({
      _tag: "Success",
      value: { values: { "0": "user", "1": "pass" } },
    }));

    await controller.toggleReveal("0", readSecret);
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().values).toEqual({ "0": "user", "1": "pass" });

    await controller.copyField("0", readSecret, () => false);
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().error).toEqual({ kind: "clipboard" });

    await controller.copyField("0", readSecret, (text) => {
      expect(text).toBe("user");
      return true;
    });
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot()).toMatchObject({
      copiedKey: "0",
      error: null,
    });

    await controller.toggleReveal("0", readSecret);
    expect(controller.getSnapshot()).toMatchObject({
      values: null,
      error: null,
    });
    expect(controller.getSnapshot().revealedKeys.size).toBe(0);
    controller.dispose();
  });

  it("prevents a late revealed copy from clearing a newer reveal's loading or error state", async () => {
    const controller = createSecretDeliveryCardController({
      expiresAt: futureIso,
      copiedResetMs: 0,
    });
    const readSuccess: SecretDeliveryReadAction = async () => ({
      _tag: "Success",
      value: { values: { "": "sk-secret" } },
    });

    await controller.toggleReveal("", readSuccess);

    let resolveCopy: ((ok: boolean) => void) | undefined;
    const copyPromise = controller.copyField(
      "",
      readSuccess,
      () =>
        new Promise<boolean>((resolve) => {
          resolveCopy = resolve;
        }),
    );

    await controller.toggleReveal("", readSuccess);

    let resolveSecondRead: ((result: SecretDeliveryReadResult) => void) | undefined;
    const secondRevealPromise = controller.toggleReveal(
      "",
      () =>
        new Promise<SecretDeliveryReadResult>((resolve) => {
          resolveSecondRead = resolve;
        }),
    );
    expect(controller.getSnapshot().loading).toBe(true);

    resolveCopy?.(true);
    await copyPromise;
    expect(controller.getSnapshot()).toMatchObject({
      loading: true,
      copiedKey: null,
    });

    const readErr = new SecretDeliveryError({ reason: "read_failed" });
    resolveSecondRead?.({ _tag: "Failure", cause: Cause.fail(readErr) });
    await secondRevealPromise;
    expect(controller.getSnapshot()).toMatchObject({
      loading: false,
      error: { kind: "read", failure: readErr },
    });
    controller.dispose();
  });

  it("reports read errors and expiration without reporting a clipboard error during masked copy", async () => {
    const expiredController = createSecretDeliveryCardController({
      expiresAt: futureIso,
      copiedResetMs: 0,
    });
    await expiredController.copyField(
      "",
      async () => ({
        _tag: "Failure",
        cause: Cause.fail(new SecretDeliveryError({ reason: "expired" })),
      }),
      async (text) => {
        const value = await text;
        return value !== null;
      },
    );
    expect(expiredController.getSnapshot()).toMatchObject({
      expired: true,
      values: null,
      error: null,
    });
    expiredController.dispose();

    const failedController = createSecretDeliveryCardController({
      expiresAt: futureIso,
      copiedResetMs: 0,
    });
    const readErr = new SecretDeliveryError({ reason: "read_failed" });
    await failedController.copyField(
      "",
      async () => ({ _tag: "Failure", cause: Cause.fail(readErr) }),
      async (text) => {
        const value = await text;
        return value !== null;
      },
    );
    expect(failedController.getSnapshot()).toMatchObject({
      expired: false,
      values: null,
      error: { kind: "read", failure: readErr },
    });
    failedController.dispose();
  });

  it("expires on wall clock, clears cached values, and drops reads arriving after the deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-01-01T00:00:00.000Z"));
    const expiresAt = IsoDateTime.make("2026-01-01T00:00:10.000Z");

    const controller = createSecretDeliveryCardController({ expiresAt });
    const unsubscribe = controller.subscribe(() => {});

    await controller.toggleReveal("", async () => ({
      _tag: "Success",
      value: { values: { "": "sk-expiring" } },
    }));
    expect(controller.getSnapshot().values).toEqual({ "": "sk-expiring" });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(controller.getSnapshot()).toMatchObject({
      expired: true,
      values: null,
      copiedKey: null,
      error: null,
    });
    expect(controller.getSnapshot().revealedKeys.size).toBe(0);
    unsubscribe();
    controller.dispose();

    vi.setSystemTime(Date.parse("2026-01-01T00:00:00.000Z"));
    const lateController = createSecretDeliveryCardController({ expiresAt });
    let resolveLateRead: ((result: SecretDeliveryReadResult) => void) | undefined;
    let clipboardSaw: string | null | undefined;
    const lateCopy = lateController.copyField(
      "",
      () =>
        new Promise<SecretDeliveryReadResult>((resolve) => {
          resolveLateRead = resolve;
        }),
      async (text) => {
        clipboardSaw = await text;
        return clipboardSaw !== null;
      },
    );

    vi.setSystemTime(Date.parse("2026-01-01T00:00:15.000Z"));
    resolveLateRead?.({ _tag: "Success", value: { values: { "": "sk-too-late" } } });
    await lateCopy;

    expect(clipboardSaw).toBeNull();
    expect(lateController.getSnapshot()).toMatchObject({
      expired: true,
      values: null,
      copiedKey: null,
      error: null,
    });
    lateController.dispose();
  });
});
