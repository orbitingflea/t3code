const STORAGE_KEY_PREFIX = "t3code:fork:preview-positions:v1:";
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_LIMIT = 100;

interface PositionMemory<T> {
  readonly get: (key: string | null) => T | undefined;
  readonly set: (key: string | null, position: T) => void;
}

interface PersistedPositionOptions<T> {
  readonly storageName: string;
  readonly limit?: number;
  readonly shouldPersistKey?: (key: string) => boolean;
  readonly isValid?: (value: unknown) => value is T;
  readonly serialize?: (value: T) => unknown;
  readonly deserialize?: (raw: unknown) => T | undefined;
  readonly storage?: Storage | null;
  readonly now?: () => number;
  readonly debounceMs?: number;
  readonly ttlMs?: number;
}

interface CodePersistedPosition {
  readonly scrollTop: number;
  readonly handledRevealKey: string | null;
}

interface StoredEntry {
  readonly k: string;
  readonly v: unknown;
  readonly t: number;
}

interface CodeScrollState {
  scrollTop: number;
  readonly scrollContainer: HTMLElement | null;
  readonly restoreFrameId: number | null;
  readonly handledRequestId: number | null;
  readonly revealedScrollTop: number | null;
}

interface TablePosition {
  position: number | "end";
  revealKey: string | null;
}

interface PdfPersistedPosition {
  page: number;
  offset: number;
  zoom: number | null;
  left: number;
  width: number;
  ratios: readonly number[];
}

const activeFlushes = new Set<() => void>();
let boundWindow: Window | null = null;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isNonNegNum = (v: unknown): v is number => isFiniteNum(v) && v >= 0;
const isNonNegInt = (v: unknown): v is number => isNonNegNum(v) && Number.isInteger(v);

function getDefaultStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function readStoredEntries(
  storage: Storage,
  key: string,
  nowMs: number,
  ttlMs: number,
): StoredEntry[] {
  let parsed: unknown;
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || parsed.v !== 1 || !Array.isArray(parsed.entries)) return [];
  const deduped = new Map<string, StoredEntry>();
  for (const item of parsed.entries) {
    if (!isRecord(item) || typeof item.k !== "string" || !isFiniteNum(item.t)) continue;
    if (nowMs - item.t > ttlMs) continue;
    deduped.delete(item.k);
    deduped.set(item.k, { k: item.k, v: item.v, t: item.t });
  }
  return [...deduped.values()];
}

function trimMap<K, V>(map: Map<K, V>, limit: number): void {
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function bindPagehide(): void {
  if (typeof window === "undefined" || boundWindow === window) return;
  boundWindow = window;
  window.addEventListener("pagehide", flushAllPersistedPreviewPositions);
}

export function flushAllPersistedPreviewPositions(): void {
  for (const flush of activeFlushes) flush();
}

export function createPersistedPositionMemory<T>(
  options: PersistedPositionOptions<T>,
): PositionMemory<T> {
  const limit = Math.max(0, Math.floor(options.limit ?? DEFAULT_LIMIT));
  const storageKey = `${STORAGE_KEY_PREFIX}${options.storageName}`;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const resolveStorage = () =>
    options.storage !== undefined ? options.storage : getDefaultStorage();
  const canPersist = (key: string) => !options.shouldPersistKey || options.shouldPersistKey(key);

  const positions = new Map<string, T>();
  const dirty = new Map<string, { readonly value: T; readonly updatedAt: number }>();
  let hydrated = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const decode = (raw: unknown): T | undefined => {
    if (options.deserialize) {
      let decoded: T | undefined;
      try {
        decoded = options.deserialize(raw);
      } catch {
        return undefined;
      }
      return decoded !== undefined && (!options.isValid || options.isValid(decoded))
        ? decoded
        : undefined;
    }
    return options.isValid ? (options.isValid(raw) ? raw : undefined) : (raw as T);
  };

  const ensureHydrated = () => {
    if (hydrated) return;
    hydrated = true;
    const storage = resolveStorage();
    if (!storage || limit === 0) return;
    for (const entry of readStoredEntries(storage, storageKey, now(), ttlMs)) {
      if (!canPersist(entry.k)) continue;
      const value = decode(entry.v);
      if (value === undefined) continue;
      positions.delete(entry.k);
      positions.set(entry.k, value);
    }
    trimMap(positions, limit);
  };

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (dirty.size === 0) return;
    const pending = [...dirty.entries()];
    dirty.clear();
    const storage = resolveStorage();
    if (!storage || limit === 0) return;

    const latest = readStoredEntries(storage, storageKey, now(), ttlMs).filter((entry) =>
      canPersist(entry.k),
    );
    const merged = new Map<string, StoredEntry>(latest.map((entry) => [entry.k, entry]));
    for (const [key, update] of pending) {
      const existing = merged.get(key);
      if (existing && existing.t > update.updatedAt) continue;
      let serialized: unknown;
      try {
        serialized = options.serialize ? options.serialize(update.value) : update.value;
      } catch {
        continue;
      }
      merged.delete(key);
      merged.set(key, { k: key, v: serialized, t: update.updatedAt });
    }
    const ordered = [...merged.values()].toSorted((a, b) => a.t - b.t);
    const kept = ordered.length > limit ? ordered.slice(ordered.length - limit) : ordered;
    try {
      storage.setItem(storageKey, JSON.stringify({ v: 1, entries: kept }));
    } catch {
      // Ignore quota or storage-disabled errors; in-memory positions stay intact.
    }
  };

  bindPagehide();
  activeFlushes.add(flush);

  return {
    get(key) {
      if (key === null) return undefined;
      ensureHydrated();
      return positions.get(key);
    },
    set(key, position) {
      if (key === null || limit === 0) return;
      ensureHydrated();
      positions.delete(key);
      positions.set(key, position);
      trimMap(positions, limit);

      if (!canPersist(key)) return;

      dirty.delete(key);
      dirty.set(key, { value: position, updatedAt: now() });
      trimMap(dirty, limit);

      if (debounceMs <= 0) {
        flush();
      } else if (timer === null) {
        timer = setTimeout(() => {
          timer = null;
          flush();
        }, debounceMs);
      }
    },
  };
}

export const previewPositionPersistence = {
  markdown: {
    storageName: "markdown",
    isValid: (v: unknown): v is { readonly index: number; readonly viewOffset: number } =>
      isRecord(v) && isNonNegInt(v.index) && isFiniteNum(v.viewOffset),
  },
  code: {
    storageName: "code",
    serialize: ({ scrollTop, handledRevealKey }: CodePersistedPosition) =>
      handledRevealKey === null ? scrollTop : { scrollTop, handledRevealKey },
    deserialize: (raw: unknown): CodePersistedPosition | undefined => {
      if (isNonNegNum(raw)) return { scrollTop: raw, handledRevealKey: null };
      if (
        isRecord(raw) &&
        isNonNegNum(raw.scrollTop) &&
        (raw.handledRevealKey === null ||
          raw.handledRevealKey === undefined ||
          typeof raw.handledRevealKey === "string")
      ) {
        return {
          scrollTop: raw.scrollTop,
          handledRevealKey: raw.handledRevealKey ?? null,
        };
      }
      return undefined;
    },
  },
  table: {
    storageName: "table",
    // Reveal request IDs restart after a reload, so a saved key could match a new line click.
    serialize: ({ position }: TablePosition) => ({ position }),
    deserialize: (raw: unknown): TablePosition | undefined =>
      isRecord(raw) && (raw.position === "end" || isNonNegInt(raw.position))
        ? { position: raw.position, revealKey: null }
        : undefined,
  },
  notebook: {
    storageName: "notebook",
    isValid: (
      v: unknown,
    ): v is { readonly visible: number; readonly cell: number; readonly offset: number } =>
      isRecord(v) &&
      isNonNegInt(v.visible) &&
      v.visible >= 1 &&
      isNonNegInt(v.cell) &&
      isFiniteNum(v.offset),
  },
  pdf: {
    storageName: "pdf",
    shouldPersistKey: (key: string) => !key.startsWith("blob:"),
    serialize: ({ page, offset, zoom, left, width }: PdfPersistedPosition) => ({
      page,
      offset,
      zoom,
      left,
      width,
    }),
    deserialize: (raw: unknown): PdfPersistedPosition | undefined =>
      isRecord(raw) &&
      isNonNegInt(raw.page) &&
      isNonNegNum(raw.offset) &&
      (raw.zoom === null || (isFiniteNum(raw.zoom) && raw.zoom > 0)) &&
      isNonNegNum(raw.left) &&
      isFiniteNum(raw.width) &&
      raw.width > 0
        ? {
            page: raw.page,
            offset: raw.offset,
            zoom: raw.zoom,
            left: raw.left,
            width: raw.width,
            ratios: [],
          }
        : undefined,
  },
} as const;

const codeScrollPositions = createPersistedPositionMemory<CodePersistedPosition>(
  previewPositionPersistence.code,
);

const codeRevealKey = (revealLine: number | null, revealRequestId: number) =>
  revealLine === null ? null : `${revealRequestId}:${revealLine}`;

/** Starts a code view at its saved offset, without repeating a line reveal the reader already left. */
export function restoreCodeScroll(
  positionKey: string | null,
  revealLine: number | null,
  revealRequestId: number,
) {
  const saved = codeScrollPositions.get(positionKey);
  const revealKey = codeRevealKey(revealLine, revealRequestId);
  const requestId =
    revealKey !== null && saved?.handledRevealKey === revealKey ? revealRequestId : null;
  return {
    handledRequestId: requestId,
    latestRequestId: requestId,
    scrollTop: saved?.scrollTop ?? 0,
  };
}

/** Saves a moved offset. An unmoved one keeps its time, so an idle tab never beats a newer save. */
export function saveCodeScroll(
  positionKey: string | null,
  state: CodeScrollState,
  revealLine: number | null,
  revealRequestId: number,
): void {
  const { scrollTop } = state;
  if (scrollTop === (codeScrollPositions.get(positionKey)?.scrollTop ?? 0)) return;
  codeScrollPositions.set(positionKey, {
    scrollTop,
    // CodeView reports where a reveal settled only after its last scroll event.
    get handledRevealKey() {
      return state.handledRequestId === revealRequestId && state.revealedScrollTop !== scrollTop
        ? codeRevealKey(revealLine, revealRequestId)
        : null;
    },
  });
}

/** Saves the mounted code view's offset on every scroll; each render replaces the last handler. */
export function trackCodeScroll(
  positionKey: string | null,
  state: CodeScrollState,
  revealLine: number | null,
  revealRequestId: number,
): void {
  const container = state.scrollContainer;
  if (!container) return;
  container.onscroll = () => {
    if (state.scrollContainer !== container || state.restoreFrameId !== null) return;
    state.scrollTop = container.scrollTop;
    saveCodeScroll(positionKey, state, revealLine, revealRequestId);
  };
}
