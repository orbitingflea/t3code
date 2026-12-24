import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadListSection } from "@t3tools/client-runtime/state/thread-list";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  isHiddenThread,
  withHiddenThreadTag,
  withoutHiddenThreadTag,
} from "@t3tools/contracts/fork/sidebarHidden";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { SidebarSection } from "../../components/Sidebar.logic";
import type { ThreadActionMenuId } from "../../components/threadActionMenu.logic";
import { SIDEBAR_HIDDEN_COPY } from "../forkCopy";

// Upstream full-app browser tests seed untagged fake threads and test upstream Settle copy/behavior.
export function resolveHiddenShelfDefaultEnabled(mode: string): boolean {
  return mode !== "test";
}

export const HIDDEN_SHELF_DEFAULT_ENABLED = resolveHiddenShelfDefaultEnabled(import.meta.env.MODE);

let hiddenShelfTestOverride: boolean | undefined;

export function isHiddenShelfEnabled(): boolean {
  return hiddenShelfTestOverride ?? HIDDEN_SHELF_DEFAULT_ENABLED;
}

export function __setHiddenShelfEnabledForTests(value: boolean | undefined): void {
  hiddenShelfTestOverride = value;
}

export function isSidebarThreadHidden(
  thread: Pick<EnvironmentThreadShell, "settledOverride" | "source"> | null | undefined,
  hiddenShelfEnabled: boolean,
): boolean {
  if (thread == null) return false;
  return (
    thread.settledOverride === "settled" || (hiddenShelfEnabled && isHiddenThread(thread.source))
  );
}

export function applyHiddenOptimisticDrop<T extends Pick<EnvironmentThreadShell, "source">>(
  thread: T,
  section: "pinned" | "active" | "settled",
  hiddenShelfEnabled: boolean,
): T {
  if (!hiddenShelfEnabled) return thread;
  const tags =
    section === "settled"
      ? withHiddenThreadTag(thread.source.tags)
      : withoutHiddenThreadTag(thread.source.tags);
  return {
    ...thread,
    source: {
      ...thread.source,
      tags,
    },
  };
}

export function wrapSidebarOverrideThreadForHidden<T extends EnvironmentThreadShell>(input: {
  readonly hiddenShelfEnabled: boolean;
  readonly serverConfigs: ReadonlySet<EnvironmentId>;
  readonly preciseNow: string;
  readonly upstream:
    | ((
        thread: T,
        threadKey: string,
      ) => { readonly section: ThreadListSection; readonly thread: T } | null)
    | undefined;
}):
  | ((
      thread: T,
      threadKey: string,
    ) => { readonly section: ThreadListSection; readonly thread: T } | null)
  | undefined {
  if (!input.hiddenShelfEnabled) return input.upstream;
  return (thread, threadKey) => {
    const upstreamResult = input.upstream?.(thread, threadKey) ?? null;
    if (upstreamResult !== null) {
      const target =
        upstreamResult.section === "settled"
          ? "settled"
          : upstreamResult.section === "pinned"
            ? "pinned"
            : "active";
      return {
        section: upstreamResult.section,
        thread: applyHiddenOptimisticDrop(upstreamResult.thread, target, true),
      };
    }
    if (
      isSidebarThreadHidden(thread, true) &&
      !(
        input.serverConfigs.has(thread.environmentId) &&
        effectiveSnoozed(thread, { now: input.preciseNow })
      )
    ) {
      return { section: "settled", thread };
    }
    return null;
  };
}

export function shouldNavigateAfterSidebarHide(input: {
  readonly threadKey: string;
  readonly currentThreadKey: string | null;
  readonly thread: Pick<EnvironmentThreadShell, "settledOverride" | "source"> | null;
  readonly hiddenShelfEnabled: boolean;
}): boolean {
  return (
    input.threadKey === input.currentThreadKey &&
    isSidebarThreadHidden(input.thread, input.hiddenShelfEnabled)
  );
}

export function shouldNavigateAfterSidebarSettle(input: {
  readonly hiddenShelfEnabled: boolean;
  readonly threadKey: string;
  readonly currentThreadKey: string | null;
  readonly thread: Pick<EnvironmentThreadShell, "settledOverride" | "source"> | null;
  readonly fallback: () => boolean;
}): boolean {
  if (!input.hiddenShelfEnabled) return input.fallback();
  return shouldNavigateAfterSidebarHide(input);
}

export function adaptThreadActionMenuForHidden(
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
  enabled: boolean,
  style: "sidebar" | "header",
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (!enabled) return items;
  return items.map((item) => {
    if (item.id === "settle") {
      return {
        ...item,
        label:
          style === "header"
            ? SIDEBAR_HIDDEN_COPY.hideThreadAction
            : SIDEBAR_HIDDEN_COPY.hideAction,
        ...(item.icon === undefined ? {} : { icon: "eye-off" }),
      };
    }
    if (item.id === "unsettle") {
      return {
        ...item,
        label:
          style === "header"
            ? SIDEBAR_HIDDEN_COPY.unhideThreadAction
            : SIDEBAR_HIDDEN_COPY.unhideAction,
        ...(item.icon === undefined ? {} : { icon: "eye" }),
      };
    }
    return item;
  });
}

export function buildBulkHiddenMenuItems(input: {
  readonly hiddenShelfEnabled: boolean;
  readonly selectedThreads: readonly EnvironmentThreadShell[];
  readonly settlingThreads: readonly EnvironmentThreadShell[];
  readonly canOperateThreads: (
    threads: readonly EnvironmentThreadShell[],
    triage?: boolean,
  ) => boolean;
  readonly fallbackSettleItem: ContextMenuItem<string>;
}): ReadonlyArray<ContextMenuItem<string>> {
  if (!input.hiddenShelfEnabled) return [input.fallbackSettleItem];
  if (input.settlingThreads.length > 0) {
    return [
      {
        id: "settle",
        label: SIDEBAR_HIDDEN_COPY.hideCount(input.settlingThreads.length),
        disabled: !input.canOperateThreads(input.settlingThreads, true),
      },
    ];
  }
  const hiddenSelectedThreads = input.selectedThreads.filter((thread) =>
    isSidebarThreadHidden(thread, true),
  );
  if (hiddenSelectedThreads.length > 0) {
    return [
      {
        id: "unsettle",
        label: SIDEBAR_HIDDEN_COPY.unhideCount(hiddenSelectedThreads.length),
        disabled: !input.canOperateThreads(hiddenSelectedThreads, true),
      },
    ];
  }
  return [];
}

export function resolveBulkHiddenActionTargets(input: {
  readonly action: string;
  readonly selectedThreads: readonly EnvironmentThreadShell[];
  readonly threadByKey: ReadonlyMap<string, EnvironmentThreadShell>;
  readonly hiddenShelfEnabled: boolean;
}): readonly EnvironmentThreadShell[] | null {
  if (input.action !== "unsettle") return null;
  if (!input.hiddenShelfEnabled) return [];
  return input.selectedThreads.flatMap((thread) => {
    if (!isSidebarThreadHidden(thread, true)) return [];
    const current = input.threadByKey.get(
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    return current && isSidebarThreadHidden(current, true) ? [current] : [];
  });
}

export function runBulkHiddenUnhide(input: {
  readonly action: string;
  readonly actionTargets: readonly EnvironmentThreadShell[];
  readonly attemptUnsettle: (threadRef: ScopedThreadRef) => void;
  readonly clearSelection: () => void;
}): boolean {
  if (input.action !== "unsettle") return false;
  for (const thread of input.actionTargets) {
    input.attemptUnsettle(scopeThreadRef(thread.environmentId, thread.id));
  }
  input.clearSelection();
  return true;
}

export function resolveBoringSidebarDropSection(input: {
  readonly list: HTMLElement | null;
  readonly point: { readonly x: number; readonly y: number };
  readonly sourceSection: SidebarSection;
}): "pinned" | "active" | "settled" | null {
  const { list, point, sourceSection } = input;
  if (list === null) return null;
  const hiddenHeader = list.querySelector<HTMLElement>('[data-testid="sidebar-settled-header"]');
  if (hiddenHeader !== null && point.y >= hiddenHeader.getBoundingClientRect().top) {
    return sourceSection === "settled" ? null : "settled";
  }
  const pinnedDivider = list.querySelector<HTMLElement>('[data-testid="sidebar-pinned-divider"]');
  if (pinnedDivider !== null && point.y < pinnedDivider.getBoundingClientRect().top) {
    return sourceSection === "pinned" ? null : "pinned";
  }
  return sourceSection === "active" ? null : "active";
}
