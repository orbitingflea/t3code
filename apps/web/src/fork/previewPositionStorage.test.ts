import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createPersistedPositionMemory,
  flushAllPersistedPreviewPositions,
  previewPositionPersistence,
} from "./previewPositionStorage";

const isNonNegNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const DAY_MS = 24 * 60 * 60 * 1000;

function createMemoryStorage(): Storage & { setCalls: number } {
  const store = new Map<string, string>();
  const storage = {
    setCalls: 0,
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      storage.setCalls += 1;
      store.set(key, value);
    },
  };
  return storage;
}

describe("previewPositionStorage", () => {
  afterEach(() => {
    flushAllPersistedPreviewPositions();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("persists and hydrates entries across a simulated page reload", () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const firstLoad = createPersistedPositionMemory<number>({
      storageName: "code-reload",
      limit: 10,
      storage,
      isValid: isNonNegNumber,
    });

    firstLoad.set("file-a", 420);
    firstLoad.set(null, 999);
    expect(firstLoad.get("file-a")).toBe(420);
    expect(firstLoad.get(null)).toBeUndefined();
    expect(storage.setCalls).toBe(0);

    vi.advanceTimersByTime(300);
    expect(storage.setCalls).toBe(1);
    expect(storage.getItem("t3code:fork:preview-positions:v1:code-reload")).not.toBeNull();

    const afterReload = createPersistedPositionMemory<number>({
      storageName: "code-reload",
      limit: 10,
      storage,
      isValid: isNonNegNumber,
    });
    expect(afterReload.get("file-a")).toBe(420);
  });

  it("enforces LRU eviction at limit in memory and in storage, even at identical timestamps", () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const now = () => 1_700_000_000_000;

    const first = createPersistedPositionMemory<number>({
      storageName: "lru",
      limit: 2,
      storage,
      now,
      debounceMs: 0,
    });
    first.set("a", 1);
    first.set("b", 2);
    first.set("a", 10);
    first.set("c", 3);

    expect(first.get("b")).toBeUndefined();
    expect(first.get("a")).toBe(10);
    expect(first.get("c")).toBe(3);

    const reloaded = createPersistedPositionMemory<number>({
      storageName: "lru",
      limit: 2,
      storage,
      now,
    });
    expect(reloaded.get("b")).toBeUndefined();
    expect(reloaded.get("a")).toBe(10);
    expect(reloaded.get("c")).toBe(3);
  });

  it("expires entries older than 30 days on hydration and prunes them on flush", () => {
    const storage = createMemoryStorage();
    let currentTime = 1_700_000_000_000;
    const now = () => currentTime;

    const first = createPersistedPositionMemory<number>({
      storageName: "expiry",
      limit: 10,
      storage,
      now,
      debounceMs: 0,
    });
    first.set("stale", 100);

    currentTime += 10 * DAY_MS;
    first.set("fresh", 200);

    // 31 days after "stale", 21 days after "fresh"
    currentTime += 21 * DAY_MS;
    const reloaded = createPersistedPositionMemory<number>({
      storageName: "expiry",
      limit: 10,
      storage,
      now,
      debounceMs: 0,
    });
    expect(reloaded.get("stale")).toBeUndefined();
    expect(reloaded.get("fresh")).toBe(200);

    reloaded.set("newest", 300);
    const raw = storage.getItem("t3code:fork:preview-positions:v1:expiry")!;
    expect(raw).not.toContain('"stale"');
    expect(raw).toContain('"fresh"');
    expect(raw).toContain('"newest"');
  });

  it("handles missing, disabled, throwing, and corrupt storage safely", () => {
    const noStorage = createPersistedPositionMemory<number>({
      storageName: "ssr",
      limit: 5,
      storage: null,
      debounceMs: 0,
    });
    noStorage.set("a", 12);
    expect(noStorage.get("a")).toBe(12);

    const throwingStorage: Storage = {
      length: 0,
      clear() {},
      key: () => null,
      removeItem() {},
      getItem() {
        throw new DOMException("SecurityError");
      },
      setItem() {
        throw new DOMException("QuotaExceededError");
      },
    };
    const guarded = createPersistedPositionMemory<number>({
      storageName: "throwing",
      limit: 5,
      storage: throwingStorage,
      debounceMs: 0,
    });
    expect(() => guarded.get("a")).not.toThrow();
    expect(() => guarded.set("a", 55)).not.toThrow();
    expect(guarded.get("a")).toBe(55);

    const corruptStorage = createMemoryStorage();
    corruptStorage.setItem("t3code:fork:preview-positions:v1:corrupt", "{not valid json");
    const fromCorrupt = createPersistedPositionMemory<number>({
      storageName: "corrupt",
      limit: 5,
      storage: corruptStorage,
      isValid: isNonNegNumber,
      debounceMs: 0,
    });
    expect(fromCorrupt.get("a")).toBeUndefined();
    fromCorrupt.set("a", 88);
    expect(fromCorrupt.get("a")).toBe(88);

    // Mixed valid and invalid entries in valid v1 wrapper
    const now = () => 1_700_000_000_000;
    corruptStorage.setItem(
      "t3code:fork:preview-positions:v1:mixed",
      JSON.stringify({
        v: 1,
        entries: [
          { k: "bad-negative", v: -5, t: now() },
          { k: "bad-type", v: "not-a-number", t: now() },
          { k: "good", v: 150, t: now() },
        ],
      }),
    );
    const fromMixed = createPersistedPositionMemory<number>({
      storageName: "mixed",
      limit: 5,
      storage: corruptStorage,
      now,
      isValid: isNonNegNumber,
    });
    expect(fromMixed.get("bad-negative")).toBeUndefined();
    expect(fromMixed.get("bad-type")).toBeUndefined();
    expect(fromMixed.get("good")).toBe(150);
  });

  it("debounces rapid writes and flushes synchronously on pagehide", () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<() => void>>();
    const storage = createMemoryStorage();
    vi.stubGlobal("window", {
      localStorage: storage,
      addEventListener(event: string, listener: () => void) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(listener);
      },
    });

    const mem = createPersistedPositionMemory<number>({
      storageName: "pagehide-flush",
      limit: 10,
      debounceMs: 300,
    });
    mem.set("doc", 10);
    mem.set("doc", 20);
    mem.set("doc", 30);
    expect(storage.setCalls).toBe(0);

    vi.advanceTimersByTime(100);
    expect(storage.setCalls).toBe(0);

    // Simulate pagehide before the 300ms debounce timer fires
    for (const listener of listeners.get("pagehide") ?? []) listener();
    expect(storage.setCalls).toBe(1);

    // Pending timer was cancelled so advancing timers does not write a second time
    vi.advanceTimersByTime(500);
    expect(storage.setCalls).toBe(1);

    const reloaded = createPersistedPositionMemory<number>({
      storageName: "pagehide-flush",
      limit: 10,
    });
    expect(reloaded.get("doc")).toBe(30);
  });

  it("merges concurrent cross-tab writes without clobbering other tabs or newer entries", () => {
    vi.useFakeTimers();
    const sharedStorage = createMemoryStorage();
    let clock = 1_700_000_000_000;
    const now = () => clock;

    const tabA = createPersistedPositionMemory<number>({
      storageName: "cross-tab",
      limit: 10,
      storage: sharedStorage,
      now,
      debounceMs: 300,
    });
    const tabB = createPersistedPositionMemory<number>({
      storageName: "cross-tab",
      limit: 10,
      storage: sharedStorage,
      now,
      debounceMs: 300,
    });

    // Tab A writes key "alpha" and "shared" at t=0
    tabA.set("alpha", 111);
    tabA.set("shared", 1);

    // Tab B writes key "beta" and a newer "shared" at t=100, then flushes immediately
    clock += 100;
    tabB.set("beta", 222);
    tabB.set("shared", 2);
    vi.advanceTimersByTime(100);
    flushAllPersistedPreviewPositions();

    // Even if Tab A flushes later with a buffered older write for "shared", Tab B's newer write wins
    // and both "alpha" and "beta" survive.
    clock += 50;
    const tabC = createPersistedPositionMemory<number>({
      storageName: "cross-tab",
      limit: 10,
      storage: sharedStorage,
      now,
      debounceMs: 300,
    });
    // Buffer a stale write at t=100 (earlier than t=150) on a fresh tab to verify timestamp guard
    const staleClock = clock - 10;
    const staleTab = createPersistedPositionMemory<number>({
      storageName: "cross-tab",
      limit: 10,
      storage: sharedStorage,
      now: () => staleClock,
      debounceMs: 300,
    });
    tabC.set("shared", 3);
    flushAllPersistedPreviewPositions();

    staleTab.set("shared", 999);
    staleTab.set("gamma", 333);
    flushAllPersistedPreviewPositions();

    const verified = createPersistedPositionMemory<number>({
      storageName: "cross-tab",
      limit: 10,
      storage: sharedStorage,
      now,
    });
    expect(verified.get("alpha")).toBe(111);
    expect(verified.get("beta")).toBe(222);
    expect(verified.get("gamma")).toBe(333);
    expect(verified.get("shared")).toBe(3);
  });

  it("strips PDF ratios on serialize while preserving in-memory ratios and validating on deserialize", () => {
    const storage = createMemoryStorage();
    const pdfMemory = createPersistedPositionMemory({
      ...previewPositionPersistence.pdf,
      limit: 50,
      storage,
      debounceMs: 0,
    });

    const fullPosition = {
      page: 4,
      offset: 120.5,
      zoom: 1.25,
      left: 16,
      width: 640,
      ratios: [1.29, 1.29, 1.29, 1.29, 1.29],
    };
    pdfMemory.set("report.pdf:1", fullPosition);

    // In-session read keeps full ratios array
    expect(pdfMemory.get("report.pdf:1")?.ratios).toEqual([1.29, 1.29, 1.29, 1.29, 1.29]);

    // Persisted JSON omits ratios
    const storedRaw = storage.getItem("t3code:fork:preview-positions:v1:pdf")!;
    expect(storedRaw).not.toContain("ratios");

    // Reloaded memory restores page/offset/zoom/left/width with empty ratios
    const reloaded = createPersistedPositionMemory({
      ...previewPositionPersistence.pdf,
      limit: 50,
      storage,
    });
    expect(reloaded.get("report.pdf:1")).toEqual({
      page: 4,
      offset: 120.5,
      zoom: 1.25,
      left: 16,
      width: 640,
      ratios: [],
    });

    // Rejects corrupt persisted PDF records (e.g. width <= 0 avoids divide-by-zero)
    expect(
      previewPositionPersistence.pdf.deserialize({
        page: 1,
        offset: 0,
        zoom: null,
        left: 0,
        width: 0,
      }),
    ).toBeUndefined();
    expect(
      previewPositionPersistence.pdf.deserialize({
        page: -1,
        offset: 0,
        zoom: null,
        left: 0,
        width: 600,
      }),
    ).toBeUndefined();
    expect(
      previewPositionPersistence.pdf.deserialize({
        page: 0,
        offset: 0,
        zoom: 0,
        left: 0,
        width: 600,
      }),
    ).toBeUndefined();
  });

  it("excludes ephemeral blob PDF keys from persisted storage while keeping them in session memory", () => {
    const storage = createMemoryStorage();
    const now = () => 1_700_000_000_000;
    const pdfMemory = createPersistedPositionMemory({
      ...previewPositionPersistence.pdf,
      limit: 50,
      storage,
      now,
      debounceMs: 0,
    });

    const draftPosition = {
      page: 3,
      offset: 80,
      zoom: 1.5,
      left: 0,
      width: 640,
      ratios: [1.3, 1.3, 1.3, 1.3],
    };
    pdfMemory.set("blob:0", draftPosition);
    pdfMemory.set("blob:https://app.test/ephemeral-draft", draftPosition);

    // Draft blobs still restore within the same session
    expect(pdfMemory.get("blob:0")).toEqual(draftPosition);
    expect(pdfMemory.get("blob:https://app.test/ephemeral-draft")).toEqual(draftPosition);
    // Ephemeral blob keys are never persisted to localStorage
    expect(storage.setCalls).toBe(0);
    expect(storage.getItem("t3code:fork:preview-positions:v1:pdf")).toBeNull();

    // Pre-existing stale blob entries from earlier builds are ignored on hydration and dropped on flush
    storage.setItem(
      "t3code:fork:preview-positions:v1:pdf",
      JSON.stringify({
        v: 1,
        entries: [
          {
            k: "blob:0",
            v: { page: 5, offset: 40, zoom: 1.25, left: 0, width: 640 },
            t: now(),
          },
          {
            k: "env-1:attachment-42",
            v: { page: 2, offset: 12, zoom: null, left: 0, width: 640 },
            t: now(),
          },
        ],
      }),
    );

    const afterReload = createPersistedPositionMemory({
      ...previewPositionPersistence.pdf,
      limit: 50,
      storage,
      now,
      debounceMs: 0,
    });
    expect(afterReload.get("blob:0")).toBeUndefined();
    expect(afterReload.get("env-1:attachment-42")?.page).toBe(2);

    afterReload.set("env-1:attachment-99", draftPosition);
    const persisted = storage.getItem("t3code:fork:preview-positions:v1:pdf")!;
    expect(persisted).not.toContain("blob:0");
    expect(persisted).toContain("env-1:attachment-42");
    expect(persisted).toContain("env-1:attachment-99");
  });

  it("validates markdown, table, and notebook shapes at the storage boundary", () => {
    expect(previewPositionPersistence.markdown.isValid({ index: 3, viewOffset: -12.5 })).toBe(true);
    expect(previewPositionPersistence.markdown.isValid({ index: -1, viewOffset: 0 })).toBe(false);
    expect(previewPositionPersistence.markdown.isValid({ index: 1.5, viewOffset: 0 })).toBe(false);

    const { deserialize } = previewPositionPersistence.table;
    // Entries from earlier builds still hold a reveal key.
    expect(deserialize({ position: 42, revealKey: "1:42" })).toEqual({
      position: 42,
      revealKey: null,
    });
    expect(deserialize({ position: "end" })).toEqual({ position: "end", revealKey: null });
    expect(deserialize({ position: -1 })).toBeUndefined();

    expect(
      previewPositionPersistence.notebook.isValid({ visible: 40, cell: 25, offset: 14.5 }),
    ).toBe(true);
    expect(previewPositionPersistence.notebook.isValid({ visible: 0, cell: 0, offset: 0 })).toBe(
      false,
    );
  });

  it("decodes both stored code shapes, matching a handled reveal only to a restored tab", () => {
    const { deserialize } = previewPositionPersistence.code;
    expect(deserialize(200)).toEqual({ scrollTop: 200, handledRevealKey: null });
    expect(deserialize({ scrollTop: 200, handledRevealKey: "12:40" })).toEqual({
      scrollTop: 200,
      handledRevealKey: "0:40",
    });
    expect(deserialize({ scrollTop: -1, handledRevealKey: null })).toBeUndefined();
  });

  it("keeps a table's handled reveal in memory only", () => {
    const storage = createMemoryStorage();
    const table = () =>
      createPersistedPositionMemory({
        ...previewPositionPersistence.table,
        storage,
        debounceMs: 0,
      });
    const session = table();
    session.set("app.log", { position: 900, revealKey: "1:40" });
    expect(session.get("app.log")?.revealKey).toBe("1:40");
    expect(table().get("app.log")).toEqual({ position: 900, revealKey: null });
  });

  it("resets the debounce timer on continuous writes instead of throttling", () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const mem = createPersistedPositionMemory<number>({
      storageName: "true-debounce",
      limit: 10,
      storage,
      debounceMs: 300,
    });

    mem.set("doc", 10);
    vi.advanceTimersByTime(200);
    expect(storage.setCalls).toBe(0);

    mem.set("doc", 20);
    vi.advanceTimersByTime(200);
    expect(storage.setCalls).toBe(0);

    vi.advanceTimersByTime(100);
    expect(storage.setCalls).toBe(1);

    const reloaded = createPersistedPositionMemory<number>({
      storageName: "true-debounce",
      limit: 10,
      storage,
    });
    expect(reloaded.get("doc")).toBe(20);
  });

  it("keeps both files when two tabs flush concurrently for different files", () => {
    vi.useFakeTimers();
    const backing = createMemoryStorage();
    let clock = 1_700_000_000_000;
    const now = () => clock;

    const tabB = createPersistedPositionMemory<number>({
      storageName: "concurrent-tabs",
      limit: 10,
      storage: backing,
      now,
      debounceMs: 300,
    });

    // Trigger Tab B's flush right after Tab A reads storage mid-flush to simulate concurrent tabs.
    let armed = false;
    const tabAStorage: Storage = {
      get length() {
        return backing.length;
      },
      clear: () => backing.clear(),
      key: (index) => backing.key(index),
      removeItem: (key) => backing.removeItem(key),
      setItem: (key, value) => backing.setItem(key, value),
      getItem(key) {
        const result = backing.getItem(key);
        if (armed) {
          armed = false;
          clock += 10;
          tabB.set("beta", 222);
          vi.advanceTimersByTime(300);
        }
        return result;
      },
    };

    const tabA = createPersistedPositionMemory<number>({
      storageName: "concurrent-tabs",
      limit: 10,
      storage: tabAStorage,
      now,
      debounceMs: 300,
    });

    // Hydrate before arming so the interleaving happens inside Tab A's flush().
    tabA.get("alpha");
    tabA.set("alpha", 111);
    armed = true;
    vi.advanceTimersByTime(300);

    const reloaded = createPersistedPositionMemory<number>({
      storageName: "concurrent-tabs",
      limit: 10,
      storage: backing,
      now,
    });
    expect(reloaded.get("alpha")).toBe(111);
    expect(reloaded.get("beta")).toBe(222);
  });
});
