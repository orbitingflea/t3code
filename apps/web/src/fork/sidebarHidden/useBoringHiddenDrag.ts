import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useRef, type Dispatch, type RefObject, type SetStateAction } from "react";

import {
  resolveSidebarDropVerb,
  type SidebarDropVerb,
  type SidebarSection,
} from "../../components/Sidebar.logic";
import { useStableCallback } from "../../hooks/useStableCallback";
import { isHiddenShelfEnabled } from "./sidebarHidden";

type Point = { readonly x: number; readonly y: number };

interface DragState {
  readonly activeSection: SidebarSection;
  readonly targetSection: SidebarSection | null;
  readonly contextDrag: boolean;
}

/** Whether a drag in the list of project folders shows the sections a thread can drop on. */
export function isBoringHiddenDrag(boring: boolean, drag: DragState | null): boolean {
  return (
    boring &&
    isHiddenShelfEnabled() &&
    drag !== null &&
    !drag.contextDrag &&
    drag.activeSection !== "working"
  );
}

const SECTION_STARTS = [
  ["settled-header", "settled"],
  ["snoozed-header", "snoozed"],
  ["working-header", "working"],
  ["pinned-divider", "active"],
] as const;

function sectionAt(list: HTMLElement, y: number): SidebarSection {
  const start = SECTION_STARTS.find(([marker]) => {
    const top = list
      .querySelector(`[data-testid="sidebar-${marker}"]`)
      ?.getBoundingClientRect().top;
    return top !== undefined && y >= top;
  });
  return start?.[1] ?? "pinned";
}

/** Project folders do not sort, so dnd-kit finds no drop target: this moves a thread by section. */
export function useBoringHiddenDrag<T extends DragState>(input: {
  readonly boring: boolean;
  readonly listRef: RefObject<HTMLElement | null>;
  readonly draggedKeyRef: RefObject<string | null>;
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly sectionByThreadKey: ReadonlyMap<string, SidebarSection>;
  readonly setDragState: Dispatch<SetStateAction<T | null>>;
}) {
  const dropRef = useRef<{ verb: SidebarDropVerb; threadRef: ScopedThreadRef } | null>(null);

  const move = useStableCallback(
    (
      point: Point,
      folderMove: { readonly row: HTMLElement; readonly thread: EnvironmentThreadShell } | null,
    ) => {
      dropRef.current = null;
      const key = input.draggedKeyRef.current ?? "";
      const thread = input.threadByKey.get(key);
      const from = input.sectionByThreadKey.get(key);
      const list = input.listRef.current;
      if (!input.boring || !isHiddenShelfEnabled()) return folderMove;
      if (!thread || !list || from === undefined || from === "working") return folderMove;
      const section = folderMove ? null : sectionAt(list, point.y);
      const verb = resolveSidebarDropVerb(from, section);
      const targetSection = verb ? section : null;
      if (verb) {
        dropRef.current = { verb, threadRef: scopeThreadRef(thread.environmentId, thread.id) };
      }
      input.setDragState((current) =>
        current === null || current.targetSection === targetSection
          ? current
          : { ...current, targetSection },
      );
      return folderMove ?? { row: null, thread };
    },
  );

  const drop = (actions: Record<SidebarDropVerb, (threadRef: ScopedThreadRef) => void>) => {
    const pending = dropRef.current;
    dropRef.current = null;
    if (pending) actions[pending.verb](pending.threadRef);
  };

  return { move, drop };
}
