import { isSettledOrHiddenThread } from "@t3tools/client-runtime/fork/sidebar-hidden";
import { withoutHiddenThreadTag } from "@t3tools/contracts/fork/sidebarHidden";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import * as ThreadActionMenu from "../../components/threadActionMenu.logic";
import type { threadEnvironment } from "../../state/threads";
import { SIDEBAR_HIDDEN_COPY } from "../forkCopy";

let hiddenShelfTestOverride: boolean | undefined;

/** Off in tests by default: upstream's own tests cover Settle, which Hide replaces in the app. */
export function isHiddenShelfEnabled(): boolean {
  return hiddenShelfTestOverride ?? import.meta.env.MODE !== "test";
}

export function __setHiddenShelfEnabledForTests(value: boolean | undefined): void {
  hiddenShelfTestOverride = value;
}

/** The Hide wording, or null where upstream's Settle wording applies. */
export function hiddenCopy(): typeof SIDEBAR_HIDDEN_COPY | null {
  return isHiddenShelfEnabled() ? SIDEBAR_HIDDEN_COPY : null;
}

type ShelfCommands = Pick<typeof threadEnvironment, "settle" | "unsettle">;

/** The commands behind upstream's Settle and Un-settle actions. */
export function shelfCommands(
  commands: ShelfCommands & Pick<typeof threadEnvironment, "hide" | "unhide">,
): ShelfCommands {
  return isHiddenShelfEnabled() ? { settle: commands.hide, unsettle: commands.unhide } : commands;
}

export function hiddenUndoSummary(notice: {
  readonly action: string;
  readonly count: number;
}): string | null {
  return notice.action === "Settled" ? (hiddenCopy()?.hiddenUndo(notice.count) ?? null) : null;
}

/** Gives upstream code that reads only `settledOverride` a hidden thread as a settled one. */
export function hiddenAsSettled<
  T extends Pick<EnvironmentThreadShell, "settledOverride" | "source"> | null,
>(thread: T): T {
  return thread !== null && isSettledOrHiddenThread(thread)
    ? {
        ...thread,
        settledOverride: "settled",
        source: { ...thread.source, tags: withoutHiddenThreadTag(thread.source.tags) },
      }
    : thread;
}

function withHiddenItems<Id extends string>(
  items: ReadonlyArray<ContextMenuItem<Id>>,
): ReadonlyArray<ContextMenuItem<Id>> {
  const copy = hiddenCopy();
  if (copy === null) return items;
  return items.map((item) => {
    if (item.id !== "settle" && item.id !== "unsettle") return item;
    const hides = item.id === "settle";
    // Only the header menu has icons, and its labels name the thread.
    return item.icon === undefined
      ? { ...item, label: hides ? copy.hideAction : copy.unhideAction }
      : {
          ...item,
          label: hides ? copy.hideThreadAction : copy.unhideThreadAction,
          icon: hides ? "eye-off" : "eye",
        };
  });
}

export const buildSidebarThreadMenuItems: typeof ThreadActionMenu.buildSidebarThreadMenuItems = (
  ...args
) => withHiddenItems(ThreadActionMenu.buildSidebarThreadMenuItems(...args));

export const buildThreadActionMenuItems: typeof ThreadActionMenu.buildThreadActionMenuItems = (
  ...args
) => withHiddenItems(ThreadActionMenu.buildThreadActionMenuItems(...args));

/** Hides the threads of a selection that are not hidden, or unhides a selection that all is. */
export function bulkHiddenMenuItem<T>(
  selected: readonly T[],
  hiding: readonly T[],
  canOperate: (threads: readonly T[], triage: boolean) => boolean,
): ContextMenuItem<"settle" | "unsettle"> | null {
  const copy = hiddenCopy();
  if (copy === null) return null;
  return hiding.length > 0
    ? { id: "settle", label: copy.hideCount(hiding.length), disabled: !canOperate(hiding, true) }
    : {
        id: "unsettle",
        label: copy.unhideCount(selected.length),
        disabled: !canOperate(selected, true),
      };
}
