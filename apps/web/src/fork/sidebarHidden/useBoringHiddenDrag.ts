import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useLayoutEffect, useRef, type RefObject } from "react";

import type { SidebarSection } from "../../components/Sidebar.logic";
import { moveThreadContextDrag as moveThreadContextDragGhost } from "../../components/chat/threadContextDrag";
import { resolveBoringSidebarDropSection } from "./sidebarHidden";

interface BoringDragHandlerState {
  readonly enabled: boolean;
  readonly hiddenShelfEnabled: boolean;
  readonly fallbackThreadTitle: string;
  readonly sectionByThreadKey: ReadonlyMap<string, SidebarSection>;
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly applyDrop: (
    thread: EnvironmentThreadShell,
    sourceSection: SidebarSection,
    targetSection: "pinned" | "active" | "settled",
  ) => void;
}

export interface BoringHiddenDragController {
  readonly sync: (next: BoringDragHandlerState) => void;
  readonly isEnabled: () => boolean;
  readonly isDraggedFromHidden: () => boolean;
  readonly resolveMoveTargetSection: (
    point: { readonly x: number; readonly y: number },
    contextDrag: boolean,
    hasFolderMove: boolean,
    currentTargetSection: "pinned" | "active" | "settled" | null,
  ) => "pinned" | "active" | "settled" | null;
  readonly updateInsideListGhost: (point: { readonly x: number; readonly y: number }) => boolean;
  readonly handleInsideListDrop: (point: { readonly x: number; readonly y: number }) => boolean;
}

export function useBoringHiddenDrag(input: {
  readonly threadListRef: RefObject<HTMLElement | null>;
  readonly contextDragKeyRef: RefObject<string | null>;
}): BoringHiddenDragController {
  const stateRef = useRef<BoringDragHandlerState>({
    enabled: false,
    hiddenShelfEnabled: false,
    fallbackThreadTitle: "Thread",
    sectionByThreadKey: new Map(),
    threadByKey: new Map(),
    applyDrop: () => {},
  });

  const sync = (next: BoringDragHandlerState): void => {
    stateRef.current = next;
  };

  const isEnabled = (): boolean => stateRef.current.enabled;

  const isDraggedFromHidden = (): boolean => {
    const dragKey = input.contextDragKeyRef.current;
    if (dragKey === null) return false;
    return (
      stateRef.current.hiddenShelfEnabled &&
      stateRef.current.sectionByThreadKey.get(dragKey) === "settled"
    );
  };

  const resolveMoveTargetSection = (
    point: { readonly x: number; readonly y: number },
    contextDrag: boolean,
    hasFolderMove: boolean,
    currentTargetSection: "pinned" | "active" | "settled" | null,
  ): "pinned" | "active" | "settled" | null => {
    const state = stateRef.current;
    if (!state.enabled) return currentTargetSection;
    if (contextDrag || hasFolderMove) return null;
    const dragKey = input.contextDragKeyRef.current ?? "";
    const draggedSection = state.sectionByThreadKey.get(dragKey);
    if (draggedSection === undefined || draggedSection === "working") return null;
    return resolveBoringSidebarDropSection({
      list: input.threadListRef.current,
      point,
      sourceSection: draggedSection,
    });
  };

  const updateInsideListGhost = (point: { readonly x: number; readonly y: number }): boolean => {
    const state = stateRef.current;
    if (!state.enabled) return false;
    const dragKey = input.contextDragKeyRef.current ?? "";
    const draggedSection = state.sectionByThreadKey.get(dragKey);
    if (draggedSection === "working") return false;
    const thread = state.threadByKey.get(dragKey);
    if (!thread) return false;
    moveThreadContextDragGhost(point, {
      title: thread.title.trim() || state.fallbackThreadTitle,
      count: 1,
    });
    return true;
  };

  const handleInsideListDrop = (point: { readonly x: number; readonly y: number }): boolean => {
    const state = stateRef.current;
    if (!state.enabled) return false;
    const dragKey = input.contextDragKeyRef.current;
    if (dragKey === null) return false;
    const draggedSection = state.sectionByThreadKey.get(dragKey);
    if (draggedSection === undefined || draggedSection === "working") return false;
    const thread = state.threadByKey.get(dragKey);
    const targetSection = resolveBoringSidebarDropSection({
      list: input.threadListRef.current,
      point,
      sourceSection: draggedSection,
    });
    if (thread === undefined || targetSection === null) return false;
    state.applyDrop(thread, draggedSection, targetSection);
    return true;
  };

  return {
    sync,
    isEnabled,
    isDraggedFromHidden,
    resolveMoveTargetSection,
    updateInsideListGhost,
    handleInsideListDrop,
  };
}

export function useSyncBoringHiddenDrag(
  controller: BoringHiddenDragController,
  input: {
    readonly enabled: boolean;
    readonly hiddenShelfEnabled: boolean;
    readonly fallbackThreadTitle: string;
    readonly sectionByThreadKey: ReadonlyMap<string, SidebarSection>;
    readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
    readonly checkThreadOperations: (
      threads: readonly EnvironmentThreadShell[],
      triage: boolean,
    ) => boolean;
    readonly attemptSettle: (threadRef: ScopedThreadRef) => void;
    readonly attemptUnsettle: (threadRef: ScopedThreadRef) => void;
    readonly attemptPin: (threadRef: ScopedThreadRef) => void;
    readonly attemptUnpin: (threadRef: ScopedThreadRef) => void;
  },
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes latest Boring-mode Hidden drag drop handler to ref read by stable pointer sensor
  useLayoutEffect(() => {
    controller.sync({
      enabled: input.enabled,
      hiddenShelfEnabled: input.hiddenShelfEnabled,
      fallbackThreadTitle: input.fallbackThreadTitle,
      sectionByThreadKey: input.sectionByThreadKey,
      threadByKey: input.threadByKey,
      applyDrop: (thread, sourceSection, targetSection) => {
        const isTriageMove = targetSection === "settled" || sourceSection === "settled";
        if (!input.checkThreadOperations([thread], isTriageMove)) return;
        const threadRef = scopeThreadRef(thread.environmentId, thread.id);
        if (targetSection === "settled") {
          input.attemptSettle(threadRef);
        } else if (targetSection === "pinned") {
          input.attemptPin(threadRef);
        } else if (sourceSection === "settled") {
          input.attemptUnsettle(threadRef);
        } else if (sourceSection === "pinned") {
          input.attemptUnpin(threadRef);
        }
      },
    });
  });
}
