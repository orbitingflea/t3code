// The fork does not translate: upstream files take the fork's English text from here.

export const FORK_SETTING_TITLES = {
  worktreeReflink: "Reflink worktrees",
  rightPanel: "Right panel",
  fileLinkPathDepth: "File link folders",
  voiceTranscriptionModel: "Voice transcription model",
};

export const COMPACT_WHEN_IDLE_LABEL = "Compact when idle";
export const COMPACT_IDLE_THREADS_DESCRIPTION =
  "When to compact a large idle Claude thread: after you return, just before its prompt cache expires, when idle, or never. Each Claude provider can override this.";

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

/** The web calls putting a thread away "hide", so automatic settling is auto-hide here. */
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

export const RIGHT_PANEL_SETTINGS_COPY = {
  intro:
    "These choices apply to this device and override its defaults. Letters work while the + menu or an empty panel is open.",
  section: "Menu items",
  resetAll: "Reset all",
  shown: "Shown",
  hidden: "Hidden",
  noLetter: "No letter",
  none: "none",
  byDefault: (value: string) => `Default (${value})`,
  resetItem: (label: string) => `Reset ${label} to default`,
  visibilityOf: (label: string) => `${label}: shown or hidden`,
  letterOf: (label: string) => `${label}: menu letter`,
};

export const SYSTEM_MONITOR_LABEL = "System";
export const NAVIGATION_ENTRIES_RESET_LABEL = "Reset navigation entries to default";
export const NAVIGATION_ENTRIES_SEARCH_TERMS =
  "pr prs and buttons links icons hidden system monitor";

export const TERMINAL_DRAWER_BUTTON_COPY = {
  section: "Top bar",
  title: "Terminal drawer button",
  description:
    "Show the terminal drawer button in the top-right bar on this device only. You can still toggle the terminal drawer with its keyboard shortcut.",
  reset: "Reset terminal drawer button to default",
  switchLabel: "Show terminal drawer button in top bar",
  searchTerms: "terminal drawer button top bar titlebar toggle show hide hidden",
};

export const REMOTE_OPEN_SSH_COPY = {
  section: "Open in editor (SSH)",
  title: "SSH host override",
  description:
    "SSH host, user@host:port, or ~/.ssh/config alias used by Open in VS Code in this browser. Stored only on this device.",
  placeholder: "alias or user@host:port",
  reset: "Clear SSH host override",
  configureMenuItem: "Configure SSH host…",
  activeMenuPrefix: "SSH host:",
  searchTerms: "ssh remote open vscode editor host port alias override config",
};

export const SERVER_MODEL_DICTATION_COPY = {
  label: "Server model",
  groupLabel: "Server model (context-aware)",
  viaEnvironment: (environment: string) => `Server model via ${environment}`,
  description:
    "Sends finished recordings to the environment's Voice transcription model (default Gemini Helium, Medium) with recent conversation and citation context.",
  silenceHandled: "The server model handles silence itself.",
  languageDescription: "The server model detects mixed languages automatically.",
  testButton: "Test model",
  testHint: "Say a sentence. Tests pure-audio server-model dictation with no conversation context.",
  unavailableOnEnvironment: (environment: string) =>
    `${environment} does not support server-model dictation. Choose another destination.`,
  unavailableModel: "No ready server voice transcription model.",
};
