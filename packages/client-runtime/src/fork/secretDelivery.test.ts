import { IsoDateTime, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { SecretDeliveryError } from "@t3tools/contracts/fork/secretDelivery";
import { resolveT3McpSummaryAction } from "@t3tools/shared/t3McpToolPresentation";
import { resolveT3McpToolPresentation } from "@t3tools/shared/t3McpToolPresentationCopy";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";

import { summarizeT3ToolCalls } from "../t3ToolSummary.ts";
import {
  createSecretDeliveryController,
  isSecretDeliveryGoneError,
  secretDeliveryDisplay,
  secretDeliveryErrorMessage,
  secretDeliveryExpiredDisplay,
  secretDeliveryFailureMessage,
  secretDeliveryFields,
  secretDeliveryLink,
  secretDeliveryPrivacyLabel,
  secretDeliveryPrivacyNote,
  secretDeliveryRemainingMs,
  type SecretDeliveryReadResult,
} from "./secretDelivery.ts";

const futureIso = IsoDateTime.make("2026-01-02T00:00:00.000Z");
const nowBefore = Date.parse("2026-01-01T12:00:00.000Z");
const nowAfter = Date.parse("2026-01-02T00:00:01.000Z");

const baseItem = {
  id: TurnItemId.make("turn-item:secret-delivery:1"),
  threadId: ThreadId.make("thread-1"),
  expiresAt: futureIso,
};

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

  it("extracts links, classifies expiration errors, and resolves translatable messages", () => {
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
    expect(secretDeliveryFailureMessage(readErr)).toBe("Could not read this secret.");

    const prefixResolve = ((input: unknown) => `[L] ${String(input)}`) as Parameters<
      typeof secretDeliveryPrivacyLabel
    >[0];
    expect(secretDeliveryPrivacyLabel(prefixResolve)).toBe("[L] Available for 24h");
    expect(secretDeliveryPrivacyNote(prefixResolve)).toContain("[L] ");
    expect(secretDeliveryExpiredDisplay(prefixResolve)).toEqual({
      kind: "expired",
      label: "[L] Expired",
    });
    expect(secretDeliveryErrorMessage({ kind: "copy_failed" }, prefixResolve)).toBe(
      "[L] Could not copy to clipboard.",
    );
    expect(secretDeliveryErrorMessage({ kind: "missing_value" }, prefixResolve)).toBe(
      "[L] This secret value is missing.",
    );
  });

  it("does not cache masked values on failed copy and clears stale errors on retry", async () => {
    const readSecret = vi.fn<() => Promise<SecretDeliveryReadResult>>(async () => ({
      _tag: "Success",
      value: { values: { "": "sk-secret-123" } },
    }));
    let allowCopy = false;
    const copyToClipboard = vi.fn(
      async (resolveValue: () => string | null | Promise<string | null>) => {
        const value = await resolveValue();
        if (value === null) return "aborted" as const;
        return allowCopy ? ("copied" as const) : ("failed" as const);
      },
    );

    const controller = createSecretDeliveryController({
      item: baseItem,
      visibility: "local",
      canRead: true,
      readSecret,
      copyToClipboard,
      now: () => nowBefore,
    });
    const unsubscribe = controller.subscribe(() => {});

    await controller.copyField("");
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().values).toBeNull();
    expect(controller.getSnapshot().error).toEqual({ kind: "copy_failed" });
    expect(controller.getSnapshot().copiedKey).toBeNull();

    allowCopy = true;
    await controller.copyField("");
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().values).toBeNull();
    expect(controller.getSnapshot().error).toBeNull();
    expect(controller.getSnapshot().copiedKey).toBe("");

    unsubscribe();
  });

  it("starts copyToClipboard synchronously before readSecret resolves and clears values on expiry", async () => {
    vi.useFakeTimers();
    try {
      let resolveRead!: (value: SecretDeliveryReadResult) => void;
      const readSecret = vi.fn(
        () =>
          new Promise<SecretDeliveryReadResult>((resolve) => {
            resolveRead = resolve;
          }),
      );
      let startedBeforeResolve = false;
      const copyToClipboard = vi.fn(
        async (resolveValue: () => string | null | Promise<string | null>) => {
          const pending = resolveValue();
          startedBeforeResolve = pending instanceof Promise;
          const secret = await pending;
          return secret === "sk-async" ? ("copied" as const) : ("aborted" as const);
        },
      );

      let currentNow = Date.parse(futureIso) - 5_000;
      const controller = createSecretDeliveryController({
        item: baseItem,
        visibility: "local",
        canRead: true,
        readSecret,
        copyToClipboard,
        now: () => currentNow,
      });
      const unsubscribe = controller.subscribe(() => {});

      const copyPromise = controller.copyField("");
      expect(copyToClipboard).toHaveBeenCalledTimes(1);
      expect(startedBeforeResolve).toBe(true);
      resolveRead({ _tag: "Success", value: { values: { "": "sk-async" } } });
      await copyPromise;
      expect(controller.getSnapshot().copiedKey).toBe("");
      expect(controller.getSnapshot().values).toBeNull();

      readSecret.mockImplementationOnce(async () => ({
        _tag: "Success",
        value: { values: { "": "sk-revealed" } },
      }));
      await controller.toggleReveal("");
      expect(controller.getSnapshot().values).toEqual({ "": "sk-revealed" });

      currentNow = Date.parse(futureIso) + 1;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(controller.getSnapshot().values).toBeNull();
      expect(controller.getSnapshot().revealedKeys.size).toBe(0);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("collapses to expired without reporting copy_failed when readSecret reports expired", async () => {
    const readSecret = vi.fn<() => Promise<SecretDeliveryReadResult>>(async () => ({
      _tag: "Failure",
      cause: Cause.fail(new SecretDeliveryError({ reason: "expired" })),
    }));
    const copyToClipboard = vi.fn(
      async (resolveValue: () => string | null | Promise<string | null>) => {
        const value = await resolveValue();
        return value === null ? ("aborted" as const) : ("copied" as const);
      },
    );
    const controller = createSecretDeliveryController({
      item: baseItem,
      visibility: "local",
      canRead: true,
      readSecret,
      copyToClipboard,
      now: () => nowBefore,
    });
    const unsubscribe = controller.subscribe(() => {});

    await controller.copyField("");
    expect(controller.getSnapshot().serverExpired).toBe(true);
    expect(controller.getSnapshot().error).toBeNull();
    expect(controller.getSnapshot().values).toBeNull();

    unsubscribe();
  });

  it("gives deliver_secret its own summary action separate from request_secret", () => {
    expect(resolveT3McpSummaryAction("deliver_secret", {})).toBe("secret-delivery");
    expect(resolveT3McpSummaryAction("request_secret", {})).toBe("secret-request");
    expect(resolveT3McpToolPresentation("deliver_secret", {})?.displayName).toBe("Share a secret");
    expect(
      summarizeT3ToolCalls("secret-delivery", [{ input: {}, output: {}, outcome: "completed" }]),
    ).toEqual({ label: "Shared 1 secret", failedCount: 0 });
    expect(
      summarizeT3ToolCalls("secret-delivery", [
        { input: {}, output: {}, outcome: "completed" },
        { input: {}, output: {}, outcome: "completed" },
      ]),
    ).toEqual({ label: "Shared 2 secrets", failedCount: 0 });
    expect(
      summarizeT3ToolCalls("secret-delivery", [{ input: {}, output: {}, outcome: "failed" }]),
    ).toEqual({ label: "Tried to share 1 secret", failedCount: 1 });
  });
});
