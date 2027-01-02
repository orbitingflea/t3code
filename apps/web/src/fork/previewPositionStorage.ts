const STORAGE_KEY_PREFIX = "t3code:fork:preview-positions:v1:";
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_LIMIT = 100;

interface PositionMemory<T> {
  readonly get: (key: string | null) => T | undefined;
  readonly set: (key: string | null, position: T, options?: { readonly persist?: boolean }) => void;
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
}

interface CodeReadingPosition {
  readonly line: number | null;
  readonly offset: number;
}

interface CodePersistedPosition {
  readonly position: CodeReadingPosition | null;
  readonly handledRevealKey: string | null;
  /** In-memory only: tracks dialog-to-panel handoff for a specific reveal request ID. */
  readonly handledRequestId?: number | null;
}

interface StoredEntry {
  readonly k: string;
  readonly v: unknown;
  readonly t: number;
}

interface CodeScrollState {
  position: CodeReadingPosition | null;
  readonly scrollContainer: HTMLElement | null;
  readonly cancelRestore: (() => void) | null;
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

function parseJson(raw: string | null): unknown {
  try {
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

const dropItem = (storage: Storage, key: string) => {
  try {
    storage.removeItem(key);
  } catch {}
};

function readItem(storage: Storage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function parseEntry(raw: string | null, nowMs: number) {
  const parsed = parseJson(raw);
  return isRecord(parsed) && isFiniteNum(parsed.t) && nowMs - parsed.t <= DEFAULT_TTL_MS
    ? { v: parsed.v, t: parsed.t }
    : undefined;
}

function parseLegacyEntries(raw: string | null, nowMs: number): StoredEntry[] {
  const parsed = parseJson(raw);
  if (!isRecord(parsed) || parsed.v !== 1 || !Array.isArray(parsed.entries)) return [];
  const deduped = new Map<string, StoredEntry>();
  for (const item of parsed.entries) {
    if (!isRecord(item) || typeof item.k !== "string" || !isFiniteNum(item.t)) continue;
    if (nowMs - item.t > DEFAULT_TTL_MS) continue;
    deduped.delete(item.k);
    deduped.set(item.k, { k: item.k, v: item.v, t: item.t });
  }
  return [...deduped.values()];
}

function listEntryKeys(storage: Storage, prefix: string): string[] {
  const keys: string[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
  } catch {
    return [];
  }
  return keys;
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
  const legacyKey = `${STORAGE_KEY_PREFIX}${options.storageName}`;
  const entryPrefix = `${legacyKey}:`;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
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

  const readStored = (storage: Storage, nowMs: number, prune: boolean): StoredEntry[] => {
    const entries: StoredEntry[] = [];
    for (const storageKey of listEntryKeys(storage, entryPrefix)) {
      const k = storageKey.slice(entryPrefix.length);
      const entry = canPersist(k) ? parseEntry(readItem(storage, storageKey), nowMs) : undefined;
      if (entry) entries.push({ k, v: entry.v, t: entry.t });
      else if (prune) dropItem(storage, storageKey);
    }
    return entries;
  };

  const ensureHydrated = () => {
    if (hydrated) return;
    hydrated = true;
    const storage = resolveStorage();
    if (!storage || limit === 0) return;
    const nowMs = now();
    const merged = new Map<string, StoredEntry>();
    for (const entry of parseLegacyEntries(readItem(storage, legacyKey), nowMs)) {
      if (canPersist(entry.k)) merged.set(entry.k, entry);
    }
    for (const entry of readStored(storage, nowMs, false)) {
      if ((merged.get(entry.k)?.t ?? -Infinity) > entry.t) continue;
      merged.delete(entry.k);
      merged.set(entry.k, entry);
    }
    for (const entry of [...merged.values()].toSorted((a, b) => a.t - b.t)) {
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
    const nowMs = now();

    const writeEntry = (key: string, v: unknown, t: number, overwriteEqual: boolean): boolean => {
      const storageKey = `${entryPrefix}${key}`;
      const existing = parseEntry(readItem(storage, storageKey), nowMs);
      if (existing && (overwriteEqual ? existing.t > t : existing.t >= t)) return true;
      try {
        storage.setItem(storageKey, JSON.stringify({ v, t }));
        return true;
      } catch {
        return false;
      }
    };

    for (const [key, update] of pending) {
      try {
        writeEntry(
          key,
          options.serialize ? options.serialize(update.value) : update.value,
          update.updatedAt,
          true,
        );
      } catch {}
    }

    const legacyRaw = readItem(storage, legacyKey);
    if (legacyRaw !== null) {
      const migrated = parseLegacyEntries(legacyRaw, nowMs)
        .filter((e) => canPersist(e.k) && decode(e.v) !== undefined)
        .every((e) => writeEntry(e.k, e.v, e.t, false));
      if (migrated) dropItem(storage, legacyKey);
    }

    const stored = readStored(storage, nowMs, true);
    if (stored.length > limit) {
      const rank = new Map([...positions.keys()].map((key, index) => [key, index]));
      stored.sort((a, b) => a.t - b.t || (rank.get(a.k) ?? -1) - (rank.get(b.k) ?? -1));
      for (const item of stored.slice(0, stored.length - limit)) {
        dropItem(storage, `${entryPrefix}${item.k}`);
      }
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
    set(key, position, setOptions) {
      if (key === null || limit === 0) return;
      ensureHydrated();
      positions.delete(key);
      positions.set(key, position);
      trimMap(positions, limit);

      if (setOptions?.persist === false || !canPersist(key)) return;

      dirty.delete(key);
      dirty.set(key, { value: position, updatedAt: now() });
      trimMap(dirty, limit);

      if (debounceMs <= 0) {
        flush();
      } else {
        if (timer !== null) clearTimeout(timer);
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
    serialize: ({ position, handledRevealKey }: CodePersistedPosition) =>
      handledRevealKey === null ? position : { position, handledRevealKey },
    deserialize: (raw: unknown): CodePersistedPosition | undefined => {
      const parsePosition = (v: unknown): CodeReadingPosition | null | undefined => {
        if (v === null) return null;
        if (
          isRecord(v) &&
          ((v.line === null && isNonNegNum(v.offset)) ||
            (isNonNegInt(v.line) && isFiniteNum(v.offset)))
        ) {
          return { line: v.line, offset: v.offset };
        }
        return undefined;
      };
      if (isNonNegNum(raw))
        return { position: { line: null, offset: raw }, handledRevealKey: null };
      const direct = parsePosition(raw);
      if (direct !== undefined) return { position: direct, handledRevealKey: null };
      if (isRecord(raw)) {
        const reveal =
          typeof raw.handledRevealKey === "string"
            ? raw.handledRevealKey.replace(/^\d+/, "0")
            : null;
        if (isNonNegNum(raw.scrollTop)) {
          return { position: { line: null, offset: raw.scrollTop }, handledRevealKey: reveal };
        }
        const pos = parsePosition(raw.position);
        if (pos !== undefined) return { position: pos, handledRevealKey: reveal };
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

const sameCodePosition = (a: CodeReadingPosition | null, b: CodeReadingPosition | null): boolean =>
  a === b || (a !== null && b !== null && a.line === b.line && a.offset === b.offset);

/** Starts a code view at its saved position, without repeating a line reveal the reader already left. */
export function restoreCodeScroll(
  positionKey: string | null,
  revealLine: number | null,
  revealRequestId: number,
) {
  const saved = codeScrollPositions.get(positionKey);
  const revealKey = codeRevealKey(revealLine, revealRequestId);
  const requestId =
    saved?.handledRequestId === revealRequestId ||
    (revealKey !== null && saved?.handledRevealKey === revealKey)
      ? revealRequestId
      : null;
  return {
    handledRequestId: requestId,
    latestRequestId: requestId,
    position: saved?.position ?? null,
  };
}

/** Saves the code view's reading position immediately before closing a dialog so a panel can pick it up. */
export function saveCodeScrollBeforeClose(
  positionKey: string | null,
  position: CodeReadingPosition | null,
  revealLine: number | null,
  revealRequestId: number,
  persist = true,
): void {
  codeScrollPositions.set(
    positionKey,
    {
      position,
      handledRevealKey: codeRevealKey(revealLine, revealRequestId),
      handledRequestId: revealRequestId,
    },
    { persist },
  );
}

export interface DeferredCodeRestoreContent {
  readonly contents: string | undefined;
  readonly complete: boolean | undefined;
  readonly waitForScrollRoom?: boolean;
}

interface PendingCodeRestore {
  readonly position: CodeReadingPosition;
  scrollTop: number;
  maxScrollTop: number | null;
  readonly content?: DeferredCodeRestoreContent;
}

const pendingCodeRestores = new WeakMap<CodeScrollState, PendingCodeRestore>();

function containerMaxScrollTop(container: HTMLElement | null): number | null {
  if (!container) return null;
  const { scrollHeight, clientHeight } = container;
  if (!Number.isFinite(scrollHeight) || !Number.isFinite(clientHeight)) return null;
  return Math.max(0, scrollHeight - clientHeight);
}

function isPendingCodeRestoreUnmoved(
  pending: PendingCodeRestore,
  container: HTMLElement | null,
  scrollTop = container?.scrollTop,
): boolean {
  if (scrollTop === undefined) return true;
  if (Math.abs(scrollTop - pending.scrollTop) <= 1) return true;
  const maxScrollTop = containerMaxScrollTop(container);
  if (maxScrollTop === null) return false;
  if (scrollTop < pending.scrollTop && Math.abs(scrollTop - maxScrollTop) <= 1) {
    pending.scrollTop = scrollTop;
    pending.maxScrollTop = maxScrollTop;
    return true;
  }
  return false;
}

/** Keeps a streamed code view's saved position pending until more content arrives. */
export function deferCodeRestore(
  state: CodeScrollState,
  position: CodeReadingPosition,
  scrollTop = 0,
  content?: DeferredCodeRestoreContent,
): void {
  pendingCodeRestores.set(state, {
    position,
    scrollTop,
    maxScrollTop: containerMaxScrollTop(state.scrollContainer),
    ...(content ? { content } : {}),
  });
}

/** Returns the deferred saved position while the container has not scrolled away from it. */
export function pendingCodeRestore(
  state: CodeScrollState,
  scrollTop?: number,
): CodeReadingPosition | null {
  const pending = pendingCodeRestores.get(state);
  if (pending === undefined) return null;
  return isPendingCodeRestoreUnmoved(pending, state.scrollContainer, scrollTop)
    ? pending.position
    : null;
}

/** Claims a deferred streamed restore once new content or scroll room renders without user scrolling. */
export function consumeDeferredCodeRestore(
  state: CodeScrollState,
  scrollContainer: HTMLElement,
  revealLine: number | null,
  revealRequestId: number,
  content?: DeferredCodeRestoreContent,
): boolean {
  const pending = pendingCodeRestores.get(state);
  if (pending === undefined) return false;
  const revealPending = revealLine !== null && state.handledRequestId !== revealRequestId;
  if (revealPending || !isPendingCodeRestoreUnmoved(pending, scrollContainer)) {
    pendingCodeRestores.delete(state);
    return false;
  }
  const currentMaxScrollTop = containerMaxScrollTop(scrollContainer);
  const canScrollFurther =
    pending.content?.waitForScrollRoom === true &&
    currentMaxScrollTop !== null &&
    (pending.position.line === null
      ? currentMaxScrollTop >= pending.position.offset
      : pending.maxScrollTop !== null && currentMaxScrollTop > pending.maxScrollTop + 1);
  if (
    !canScrollFurther &&
    pending.content !== undefined &&
    content !== undefined &&
    pending.content.contents === content.contents &&
    pending.content.complete === content.complete
  ) {
    return false;
  }
  pendingCodeRestores.delete(state);
  state.position = pending.position;
  return true;
}

/** Saves the code view's current reading position on unmount before a pending scroll event fires. */
export function saveCodeScroll(
  positionKey: string | null,
  state: CodeScrollState,
  revealLine: number | null,
  revealRequestId: number,
  previousPosition: CodeReadingPosition | null,
  scrollTop: number | undefined,
): void {
  const pending = pendingCodeRestores.get(state);
  pendingCodeRestores.delete(state);
  if (
    pending !== undefined &&
    isPendingCodeRestoreUnmoved(pending, state.scrollContainer, scrollTop)
  ) {
    state.position = pending.position;
    return;
  }
  if (sameCodePosition(state.position, previousPosition)) return;
  codeScrollPositions.set(positionKey, {
    position: state.position,
    handledRevealKey:
      state.handledRequestId === revealRequestId && state.revealedScrollTop !== scrollTop
        ? codeRevealKey(revealLine, revealRequestId)
        : null,
  });
}

/** Saves the mounted code view's reading position on scroll. */
export function trackCodeScroll(
  positionKey: string | null,
  state: CodeScrollState,
  revealLine: number | null,
  revealRequestId: number,
  readPosition: (scrollContainer: HTMLElement) => CodeReadingPosition | null,
): void {
  const container = state.scrollContainer;
  if (!container) return;

  container.onscroll = () => {
    if (state.scrollContainer !== container || state.cancelRestore !== null) return;
    const pending = pendingCodeRestores.get(state);
    if (pending !== undefined && isPendingCodeRestoreUnmoved(pending, container)) return;
    pendingCodeRestores.delete(state);
    const position = readPosition(container);
    if (sameCodePosition(position, state.position)) return;
    state.position = position;
    const { scrollTop } = container;
    codeScrollPositions.set(positionKey, {
      position,
      // CodeView reports where a reveal settled only after its last scroll event.
      get handledRevealKey() {
        return state.handledRequestId === revealRequestId && state.revealedScrollTop !== scrollTop
          ? codeRevealKey(revealLine, revealRequestId)
          : null;
      },
    });
  };
}
