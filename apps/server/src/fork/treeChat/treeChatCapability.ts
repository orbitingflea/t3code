import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

export const TREE_CHAT_PANEL_ENV = "T3CODE_TREE_CHAT_PANEL" as const;

const TREE_CHAT_PANEL_DISABLED_VALUES = new Set(["0", "false", "no", "off", "n"]);

function parseTreeChatPanelEnabled(raw: string | undefined): boolean {
  if (raw === undefined) return true;
  return !TREE_CHAT_PANEL_DISABLED_VALUES.has(raw.trim().toLowerCase());
}

/** Synchronous check for `McpSchema.EnabledWhen` callbacks where Effect services are unavailable. */
export function isTreeChatPanelEnvEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return parseTreeChatPanelEnabled(env[TREE_CHAT_PANEL_ENV]);
}

export const treeChatPanelCapabilities = Effect.fn("treeChat.capabilities")(function* () {
  const env = yield* HostProcess.Environment;
  return parseTreeChatPanelEnabled(env[TREE_CHAT_PANEL_ENV]) ? { treeChatPanel: true } : {};
});
