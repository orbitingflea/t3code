// The fork does not translate: upstream files take the fork's English text from here.

export const WHILE_IDLE_COMPACTING_LABEL = "Compacting while idle…";
export const WHILE_IDLE_COMPACTION_TITLE = "Context automatically compacted while idle";
export const AUTO_WINDOW_COMPACTING_LABEL = "Auto-compacting context…";
export const AUTO_WINDOW_COMPACTION_TITLE = "Context automatically compacted";
export const COMPACT_WHEN_IDLE_LABEL = "Compact when idle";

export const SYSTEM_MONITOR_LABEL = "System";
export const SPOKEN_REPLY_SPEAKING_LABEL = "Speaking";

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

export function forkToolSummaryLabel(count: number, done: boolean): string {
  return `${done ? "Used" : "Tried to use"} the Dashboard ${counted(count, "time")}`;
}

export function forkSecretDeliverySummaryLabel(count: number, done: boolean): string {
  return `${done ? "Shared" : "Tried to share"} ${counted(count, "secret")}`;
}

export const SIDEBAR_HIDDEN_COPY = {
  shelfLabel: "Hidden",
  hideAction: "Hide",
  unhideAction: "Unhide",
  hideThreadAction: "Hide thread",
  unhideThreadAction: "Unhide thread",
  hideGroupAction: "Hide group",
  unhideGroupAction: "Unhide group",
  hideCount: (count: number) => `Hide (${count})`,
  unhideCount: (count: number) => `Unhide (${count})`,
  failedToHide: "Failed to hide thread",
  failedToUnhide: "Failed to unhide thread",
  failedToUndoHide: "Failed to undo hide",
  hiddenStatus: "Hidden",
  unhidingStatus: "Unhiding...",
  hiddenUndo: (count: number) => (count === 1 ? "Hidden," : `Hidden ${count},`),
} as const;

/** The fork calls putting a thread away "hide", so automatic settling is auto-hide here. */
export const AUTO_HIDE_COPY = {
  section: "Auto-hide",
  inactive: "Auto-hide inactive threads",
  inactiveDescription: "Hide sidebar threads with no activity for this long.",
  inactiveReset: "Reset auto-hide to default",
  merged: "Auto-hide merged threads",
  mergedDescription:
    "Hide a thread when its pull request merges. A closed pull request always hides it.",
  mergedReset: "Reset auto-hide on merge to default",
  days: "Days of inactivity before auto-hide",
  daysDescription:
    "New activity brings an auto-hidden thread back. A thread you hide yourself stays hidden.",
  keepPullRequestsDescription:
    "Inactivity does not hide threads with a pull request. Merge and close still do.",
  behavior: "Auto-hide behavior",
  behaviorFailed: "Failed to update auto-hide",
  behaviorUnsupported:
    "This environment's server does not support turning auto-hide off per thread yet. Update the server to use it.",
  shortcut: "Thread: Hide",
  boringSidebarDescription:
    "Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Hidden stay below the folders.",
  archiveTile: "Hidden threads",
  archiveTileDescription: "Cleared from Hidden.",
  searchTerms: "auto-settle settle settled hide hidden",
};

/** Hide texts that only the phone apps show. */
export const PHONE_HIDE_COPY = {
  hiddenThreads: (count: number) => counted(count, "hidden thread"),
  collapseHidden: "Collapses the hidden threads.",
  expandHidden: "Expands the hidden threads.",
  showMoreHidden: (count: number) =>
    `Show ${count} more hidden ${count === 1 ? "thread" : "threads"}`,
  showMoreCount: (count: number) => `Show more (${count} hidden)`,
  hideTitle: (title: string) => `Hide ${title}`,
  unhideTitle: (title: string) => `Unhide ${title}`,
  arrangeHint: "Drag to reorder, pin, or hide. Changes save when you drop.",
  hidNotice: (count: number) => (count === 1 ? "Hid thread" : `Hid ${count} threads`),
  hiddenThread: "Hidden thread",
  hiddenThreadTitle: (title: string) => `Hidden: ${title}`,
  titleHidden: (title: string) => `${title} · Hidden`,
  couldNotHide: (count = 1) =>
    count === 1 ? "Could not hide thread" : `Could not hide ${count} threads`,
  couldNotUnhide: (count = 1) =>
    count === 1 ? "Could not unhide thread" : `Could not unhide ${count} threads`,
  couldNotUndoHide: "Could not undo hide",
  notHidden: "The thread could not be hidden.",
  notUnhidden: "The thread could not be unhidden.",
  hideUnsupported:
    "This environment's server does not support hiding yet. Update the server to use Hide.",
  couldNotUpdateAutoHide: "Could not update auto-hide",
  autoHideNotChanged: "The auto-hide setting could not be changed.",
  daysBeforeAutoHide: "Days before auto-hide",
  autoHideDefaultsDiffer: "Auto-hide defaults differ",
  applyAutoHideDefaults: "Apply auto-hide defaults",
} as const;
