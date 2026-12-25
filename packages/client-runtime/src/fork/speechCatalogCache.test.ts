import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisProvider,
} from "@t3tools/contracts/readAloud";
import { describe, expect, it, vi } from "vite-plus/test";

import { BearerConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { createEnvironmentReadAloud } from "../readAloud.ts";
import { createSpeechCatalogCache } from "./speechCatalogCache.ts";

const ENVIRONMENT_ID = EnvironmentId.make("env-1");

function makePrepared(connectionId: string): PreparedConnection {
  const url = `https://${connectionId}.example.test`;
  return {
    environmentId: ENVIRONMENT_ID,
    label: connectionId,
    httpBaseUrl: url,
    socketUrl: `wss://${connectionId}.example.test/ws`,
    httpAuthorization: { _tag: "Bearer", token: "token" },
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: connectionId,
      connectionId,
    }),
  };
}

function makeCatalog(defaultModel = "kokoro", error?: string): SpeechSynthesisCatalog {
  return {
    ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
    defaultModel,
    ...(error === undefined ? {} : { error }),
  };
}

function makeSettings(overrides: Partial<ReadAloudSettings> = {}): ReadAloudSettings {
  return {
    ...DEFAULT_READ_ALOUD_SETTINGS,
    provider: "local",
    environmentId: ENVIRONMENT_ID,
    ...overrides,
  };
}

describe("createSpeechCatalogCache", () => {
  it("shares one catalog request across voice-call sentences within the TTL without cancelling siblings", async () => {
    vi.useFakeTimers();
    try {
      const prepared = makePrepared("conn-1");
      const firstFetch = Promise.withResolvers<SpeechSynthesisCatalog>();
      const calls: Array<{
        readonly prepared: PreparedConnection;
        readonly provider: SpeechSynthesisProvider;
      }> = [];

      const getCatalog = createSpeechCatalogCache(async (conn, provider) => {
        calls.push({ prepared: conn, provider });
        if (calls.length === 1) return firstFetch.promise;
        return makeCatalog("kokoro-v2");
      });

      const firstAbort = new AbortController();
      const secondAbort = new AbortController();

      const first = getCatalog(prepared, "local", firstAbort.signal);
      const second = getCatalog(prepared, "local", secondAbort.signal);

      firstAbort.abort(new Error("cancelled"));
      await expect(first).rejects.toThrow("cancelled");

      firstFetch.resolve(makeCatalog("kokoro-v1"));
      await expect(second).resolves.toMatchObject({ defaultModel: "kokoro-v1" });

      vi.advanceTimersByTime(30_000);
      await expect(
        getCatalog(prepared, "local", new AbortController().signal),
      ).resolves.toMatchObject({ defaultModel: "kokoro-v1" });
      expect(calls).toHaveLength(1);

      vi.advanceTimersByTime(30_001);
      await expect(
        getCatalog(prepared, "local", new AbortController().signal),
      ).resolves.toMatchObject({ defaultModel: "kokoro-v2" });
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses the initial catalog across chunks of the same Read Aloud session past 60s", async () => {
    vi.useFakeTimers();
    try {
      const prepared = makePrepared("conn-1");
      let calls = 0;

      const getCatalog = createSpeechCatalogCache(async () => {
        calls += 1;
        if (calls > 1) throw new Error("catalog offline");
        return makeCatalog("kokoro");
      });

      const sessionAbort = new AbortController();
      await expect(getCatalog(prepared, "local", sessionAbort.signal)).resolves.toMatchObject({
        defaultModel: "kokoro",
      });
      expect(calls).toBe(1);

      vi.advanceTimersByTime(90_000);
      await expect(getCatalog(prepared, "local", sessionAbort.signal)).resolves.toMatchObject({
        defaultModel: "kokoro",
      });
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reuse an in-flight or cached catalog request after the PreparedConnection changes", async () => {
    const firstConn = makePrepared("conn-1");
    const secondConn = makePrepared("conn-2");
    const stalledFirst = Promise.withResolvers<SpeechSynthesisCatalog>();
    const requestedLabels: string[] = [];

    const getCatalog = createSpeechCatalogCache(async (conn) => {
      requestedLabels.push(conn.label);
      if (conn === firstConn) return stalledFirst.promise;
      return makeCatalog("kokoro-fresh");
    });

    const firstReading = getCatalog(firstConn, "local", new AbortController().signal);
    expect(requestedLabels).toEqual(["conn-1"]);

    await expect(
      getCatalog(secondConn, "local", new AbortController().signal),
    ).resolves.toMatchObject({ defaultModel: "kokoro-fresh" });
    expect(requestedLabels).toEqual(["conn-1", "conn-2"]);

    stalledFirst.reject(new Error("old connection failed"));
    await expect(firstReading).rejects.toThrow("old connection failed");

    await expect(
      getCatalog(secondConn, "local", new AbortController().signal),
    ).resolves.toMatchObject({ defaultModel: "kokoro-fresh" });
    expect(requestedLabels).toEqual(["conn-1", "conn-2"]);
  });

  it("evicts errored or rejected catalog fetches without clobbering a newer entry", async () => {
    vi.useFakeTimers();
    try {
      const prepared = makePrepared("conn-1");
      const firstSlow = Promise.withResolvers<SpeechSynthesisCatalog>();
      let calls = 0;

      const getCatalog = createSpeechCatalogCache(async () => {
        calls += 1;
        if (calls === 1) return makeCatalog("", "missing API key");
        if (calls === 2) return firstSlow.promise;
        return makeCatalog("kokoro-good");
      });

      await expect(
        getCatalog(prepared, "local", new AbortController().signal),
      ).resolves.toMatchObject({ error: "missing API key" });

      const slowCall = getCatalog(prepared, "local", new AbortController().signal);
      expect(calls).toBe(2);

      vi.advanceTimersByTime(60_001);
      await expect(
        getCatalog(prepared, "local", new AbortController().signal),
      ).resolves.toMatchObject({ defaultModel: "kokoro-good" });
      expect(calls).toBe(3);

      firstSlow.reject(new Error("timed out"));
      await expect(slowCall).rejects.toThrow("timed out");

      await expect(
        getCatalog(prepared, "local", new AbortController().signal),
      ).resolves.toMatchObject({ defaultModel: "kokoro-good" });
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("wires createEnvironmentReadAloud to preserve session catalogs past 60s and isolate reconnects", async () => {
    vi.useFakeTimers();
    try {
      const firstConn = makePrepared("conn-1");
      const secondConn = makePrepared("conn-2");
      let current = firstConn;
      let calls = 0;

      const readAloud = createEnvironmentReadAloud({
        connection: () => current,
        run: (async () => {
          calls += 1;
          return makeCatalog(`model-${calls}`);
        }) as Parameters<typeof createEnvironmentReadAloud>[0]["run"],
      });

      const settings = makeSettings();
      const sessionAbort = new AbortController();

      expect(await readAloud.usesPlayerSpeed(settings, sessionAbort.signal)).toBe(true);
      expect(calls).toBe(1);

      vi.advanceTimersByTime(90_000);
      expect(await readAloud.usesPlayerSpeed(settings, sessionAbort.signal)).toBe(true);
      expect(calls).toBe(1);

      current = secondConn;
      expect(await readAloud.usesPlayerSpeed(settings, new AbortController().signal)).toBe(true);
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
