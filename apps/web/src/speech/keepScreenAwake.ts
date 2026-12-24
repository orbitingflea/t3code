/** Stops the screen from turning off by itself until the returned release runs. Best effort. */
export function keepScreenAwake(): () => void {
  const released = new AbortController();
  const { signal } = released;
  const acquire = async () => {
    if (document.visibilityState !== "visible") return;
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (signal.aborted) await lock.release();
      else signal.addEventListener("abort", () => void lock.release(), { once: true });
    } catch {
      // Unsupported browsers and low-power mode refuse the lock; the recording continues.
    }
  };
  // The browser drops the lock whenever the page is hidden.
  document.addEventListener("visibilitychange", () => void acquire(), { signal });
  void acquire();
  return () => released.abort();
}
