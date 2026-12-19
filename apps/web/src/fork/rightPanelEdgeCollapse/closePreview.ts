import { create } from "zustand";

export const DEFAULT_RIGHT_PANEL_CLOSE_PREVIEW_KEY = "t3code:preview-panel-width";

/** Width storage keys whose inline right panel is previewing a drag-to-close right now. */
const useClosePreviewStore = create<{ readonly keys: ReadonlySet<string> }>(() => ({
  keys: new Set(),
}));

export function useRightPanelClosePreview(widthStorageKey: string | null | undefined): boolean {
  const key =
    widthStorageKey === null ? null : (widthStorageKey ?? DEFAULT_RIGHT_PANEL_CLOSE_PREVIEW_KEY);
  return useClosePreviewStore((state) => key !== null && state.keys.has(key));
}

export function setRightPanelClosePreview(widthStorageKey: string, active: boolean) {
  useClosePreviewStore.setState((state) => {
    if (state.keys.has(widthStorageKey) === active) return state;
    const next = new Set(state.keys);
    if (active) next.add(widthStorageKey);
    else next.delete(widthStorageKey);
    return { keys: next };
  });
}
