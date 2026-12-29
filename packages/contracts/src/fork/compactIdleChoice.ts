import {
  globalIdleCompaction,
  IDLE_COMPACTION_MODES,
  readsIdleCompactionModes,
  type ServerSettings,
} from "../settings.ts";

const [onReturn, beforeCacheExpires, off] = IDLE_COMPACTION_MODES;
export const COMPACT_IDLE_CHOICES = [
  onReturn,
  beforeCacheExpires,
  { value: "whenIdle" },
  off,
] as const;
export type CompactIdleChoice = (typeof COMPACT_IDLE_CHOICES)[number]["value"];

/** The environment-wide choice in Settings > Providers > Advanced > Compact idle threads. */
export const compactIdleChoice = (
  settings: Pick<ServerSettings, "compactIdleThreads" | "idleCompaction" | "compactWhenIdle">,
): CompactIdleChoice => {
  const mode = globalIdleCompaction(settings);
  return mode === "beforeCacheExpires" && settings.compactWhenIdle === true ? "whenIdle" : mode;
};

/** Whether a server reads `compactWhenIdle` and therefore supports "Compact when idle". */
export const readsCompactWhenIdle = (
  settings: Pick<ServerSettings, "compactIdleThreads" | "idleCompaction" | "compactWhenIdle">,
): boolean => readsIdleCompactionModes(settings) && settings.compactWhenIdle !== undefined;

/** Sets `compactWhenIdle` on server-owned settings so clients know this server reads it. */
export const withCompactWhenIdle = <S extends Pick<ServerSettings, "compactWhenIdle">>(
  settings: S,
): S => ({ ...settings, compactWhenIdle: settings.compactWhenIdle ?? false });

export const compactIdleChoicePatch = (choice: CompactIdleChoice) =>
  choice === "whenIdle"
    ? { idleCompaction: "beforeCacheExpires" as const, compactWhenIdle: true }
    : { idleCompaction: choice, compactWhenIdle: false };
