import type { SpeechSynthesisCatalog, SpeechSynthesisProvider } from "@t3tools/contracts/readAloud";
import type { PreparedConnection } from "../connection/model.ts";

const CATALOG_CACHE_TTL_MS = 60_000;

interface CachedCatalog {
  readonly expiresAt: number;
  readonly promise: Promise<SpeechSynthesisCatalog>;
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Caches speech synthesis catalogs per reading signal for the session and per live connection for
 * a short TTL so voice-call sentences avoid redundant catalog requests without retaining removed
 * connections or reusing requests across reconnects.
 */
export function createSpeechCatalogCache(
  fetchCatalog: (
    prepared: PreparedConnection,
    provider: SpeechSynthesisProvider,
  ) => Promise<SpeechSynthesisCatalog>,
) {
  const sessionCatalogs = new WeakMap<
    AbortSignal,
    Map<SpeechSynthesisProvider, SpeechSynthesisCatalog>
  >();
  const connectionCatalogs = new WeakMap<
    PreparedConnection,
    Map<SpeechSynthesisProvider, CachedCatalog>
  >();

  return async (
    prepared: PreparedConnection,
    provider: SpeechSynthesisProvider,
    signal: AbortSignal,
  ): Promise<SpeechSynthesisCatalog> => {
    signal.throwIfAborted();

    const sessionCatalog = sessionCatalogs.get(signal)?.get(provider);
    if (sessionCatalog) return sessionCatalog;

    const currentTime = performance.now();
    let byProvider = connectionCatalogs.get(prepared);
    if (byProvider) {
      for (const [key, entry] of byProvider) {
        if (entry.expiresAt <= currentTime) byProvider.delete(key);
      }
      if (byProvider.size === 0) {
        connectionCatalogs.delete(prepared);
        byProvider = undefined;
      }
    }

    let pending = byProvider?.get(provider)?.promise;
    if (!pending) {
      const entries = byProvider ?? new Map<SpeechSynthesisProvider, CachedCatalog>();
      const evict = () => {
        if (entries.get(provider)?.promise === pending) {
          entries.delete(provider);
          if (entries.size === 0) connectionCatalogs.delete(prepared);
        }
      };
      pending = fetchCatalog(prepared, provider).then(
        (resolved) => {
          if (resolved.error) evict();
          return resolved;
        },
        (error) => {
          evict();
          throw error;
        },
      );
      void pending.catch(() => {});
      entries.set(provider, { expiresAt: currentTime + CATALOG_CACHE_TTL_MS, promise: pending });
      if (!byProvider) connectionCatalogs.set(prepared, entries);
    }

    const catalog = await awaitWithSignal(pending, signal);
    signal.throwIfAborted();
    if (!catalog.error) {
      let remembered = sessionCatalogs.get(signal);
      if (!remembered) {
        remembered = new Map();
        sessionCatalogs.set(signal, remembered);
      }
      remembered.set(provider, catalog);
    }
    return catalog;
  };
}
