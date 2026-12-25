import type { SpeechSynthesisCatalog, SpeechSynthesisProvider } from "@t3tools/contracts/readAloud";
import type { PreparedConnection } from "../connection/model.ts";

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
 * Caches speech synthesis catalogs per live connection and provider, dropping failed results so
 * voice-call sentences and long readings reuse one catalog without retaining old connections.
 */
export function createSpeechCatalogCache(
  fetchCatalog: (
    prepared: PreparedConnection,
    provider: SpeechSynthesisProvider,
  ) => Promise<SpeechSynthesisCatalog>,
) {
  const catalogs = new WeakMap<
    PreparedConnection,
    Map<SpeechSynthesisProvider, Promise<SpeechSynthesisCatalog>>
  >();

  return (
    prepared: PreparedConnection,
    provider: SpeechSynthesisProvider,
    signal: AbortSignal,
  ): Promise<SpeechSynthesisCatalog> => {
    if (signal.aborted) return Promise.reject(signal.reason);
    let byProvider = catalogs.get(prepared);
    if (!byProvider) {
      byProvider = new Map();
      catalogs.set(prepared, byProvider);
    }
    let pending = byProvider.get(provider);
    if (!pending) {
      const entries = byProvider;
      pending = fetchCatalog(prepared, provider).then(
        (resolved) => {
          if (resolved.error) entries.delete(provider);
          return resolved;
        },
        (error) => {
          entries.delete(provider);
          throw error;
        },
      );
      void pending.catch(() => {});
      entries.set(provider, pending);
    }
    return awaitWithSignal(pending, signal);
  };
}
