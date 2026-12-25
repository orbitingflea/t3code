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
  it("reuses one catalog across voice-call sentences and long readings without cancelling siblings", async () => {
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
        throw new Error("unexpected catalog refetch");
      });

      const firstAbort = new AbortController();
      const secondAbort = new AbortController();

      const first = getCatalog(prepared, "local", firstAbort.signal);
      const second = getCatalog(prepared, "local", secondAbort.signal);

      firstAbort.abort(new Error("cancelled"));
      await expect(first).rejects.toThrow("cancelled");

      firstFetch.resolve(makeCatalog("kokoro-v1"));
      await expect(second).resolves.toMatchObject({ defaultModel: "kokoro-v1" });

      vi.advanceTimersByTime(90_000);
      await expect(getCatalog(prepared, "local", secondAbort.signal)).resolves.toMatchObject({
        defaultModel: "kokoro-v1",
      });
      await expect(
        getCatalog(prepared, "local", new AbortController().signal),
      ).resolves.toMatchObject({ defaultModel: "kokoro-v1" });
      expect(calls).toHaveLength(1);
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

  it("drops errored and rejected catalog fetches so the next call retries", async () => {
    const prepared = makePrepared("conn-1");
    let calls = 0;

    const getCatalog = createSpeechCatalogCache(async () => {
      calls += 1;
      if (calls === 1) return makeCatalog("", "missing API key");
      if (calls === 2) throw new Error("network down");
      return makeCatalog("kokoro-good");
    });

    await expect(
      getCatalog(prepared, "local", new AbortController().signal),
    ).resolves.toMatchObject({ error: "missing API key" });

    await expect(getCatalog(prepared, "local", new AbortController().signal)).rejects.toThrow(
      "network down",
    );

    await expect(
      getCatalog(prepared, "local", new AbortController().signal),
    ).resolves.toMatchObject({ defaultModel: "kokoro-good" });
    await expect(
      getCatalog(prepared, "local", new AbortController().signal),
    ).resolves.toMatchObject({ defaultModel: "kokoro-good" });
    expect(calls).toBe(3);
  });

  it("wires createEnvironmentReadAloud to reuse one catalog per connection and isolate reconnects", async () => {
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
    expect(await readAloud.usesPlayerSpeed(settings, sessionAbort.signal)).toBe(true);
    expect(await readAloud.usesPlayerSpeed(settings, new AbortController().signal)).toBe(true);
    expect(calls).toBe(1);

    current = secondConn;
    expect(await readAloud.usesPlayerSpeed(settings, new AbortController().signal)).toBe(true);
    expect(calls).toBe(2);
  });
});
