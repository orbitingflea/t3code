import { useSyncExternalStore } from "react";

const NARROW_TOUCH_MAX_WIDTH = 768;

function readIsTouchNarrowViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return (
    window.matchMedia("(pointer: coarse)").matches && window.innerWidth < NARROW_TOUCH_MAX_WIDTH
  );
}

function subscribeTouchNarrowViewport(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const coarseQuery = window.matchMedia("(pointer: coarse)");
  coarseQuery.addEventListener("change", onChange);
  window.addEventListener("resize", onChange);
  return () => {
    coarseQuery.removeEventListener("change", onChange);
    window.removeEventListener("resize", onChange);
  };
}

/** Detects touch phones/tablets via `(pointer: coarse)` AND narrow viewport (not width alone). */
export function useTouchNarrowViewport(): boolean {
  return useSyncExternalStore(subscribeTouchNarrowViewport, readIsTouchNarrowViewport, () => false);
}
