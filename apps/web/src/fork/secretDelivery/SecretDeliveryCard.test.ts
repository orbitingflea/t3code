import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { writeSecretToClipboard } from "./SecretDeliveryCard";

describe("writeSecretToClipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts clipboard.write with a text/plain ClipboardItem before the secret promise resolves", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { write, writeText } });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly data: Record<string, Promise<Blob>>) {}
      },
    );

    let resolveSecret: ((value: string | null) => void) | undefined;
    const secretPromise = new Promise<string | null>((resolve) => {
      resolveSecret = resolve;
    });

    const copyPromise = writeSecretToClipboard(secretPromise);
    expect(write).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();

    const items = write.mock.calls[0]![0] as Array<{ data: Record<string, Promise<Blob>> }>;
    resolveSecret?.("sk-secret-123");

    const blob = await items[0]!.data["text/plain"]!;
    expect(await blob.text()).toBe("sk-secret-123");
    await expect(copyPromise).resolves.toBe(true);
  });

  it("falls back to writeText when clipboard.write rejects for a resolved secret", async () => {
    const write = vi.fn().mockRejectedValue(new Error("unsupported"));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { write, writeText } });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly data: Record<string, Promise<Blob>>) {}
      },
    );

    await expect(writeSecretToClipboard(Promise.resolve("sk-fallback"))).resolves.toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("sk-fallback");
  });

  it("returns false without falling back to writeText when the secret promise resolves to null", async () => {
    const write = vi
      .fn()
      .mockImplementation(async (items: Array<{ data: Record<string, Promise<Blob>> }>) => {
        await items[0]!.data["text/plain"];
      });
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { clipboard: { write, writeText } });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly data: Record<string, Promise<Blob>>) {}
      },
    );

    await expect(writeSecretToClipboard(Promise.resolve(null))).resolves.toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
    expect(writeText).not.toHaveBeenCalled();
  });
});
