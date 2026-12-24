import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";

export type TreeChatPanelStatus = "unknown" | "on" | "off";

const UNKNOWN_STATUS_ATOM = Atom.make<TreeChatPanelStatus>("unknown");

const treeChatPanelStatusAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): TreeChatPanelStatus => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return "unknown";
    return config.environment.capabilities.treeChatPanel === true ? "on" : "off";
  }).pipe(Atom.withLabel(`fork-tree-chat-panel-status:${environmentId}`)),
);

function treeChatPanelStatusAtom(environmentId: EnvironmentId | null) {
  return environmentId === null
    ? UNKNOWN_STATUS_ATOM
    : treeChatPanelStatusAtomFamily(environmentId);
}

export function useTreeChatPanelStatus(environmentId: EnvironmentId | null): TreeChatPanelStatus {
  return useAtomValue(treeChatPanelStatusAtom(environmentId));
}

export function useTreeChatOfferedFor(threadRef: ScopedThreadRef | null): boolean {
  const status = useTreeChatPanelStatus(threadRef?.environmentId ?? null);
  return threadRef !== null && status === "on";
}

function readTreeChatPanelStatus(environmentId: EnvironmentId | null): TreeChatPanelStatus {
  if (environmentId === null) return "unknown";
  return appAtomRegistry.get(treeChatPanelStatusAtomFamily(environmentId));
}

/** Synchronous capability read for outside-React checks such as Reopen Closed Tab. */
export function treeChatOfferedFor(threadRef: ScopedThreadRef | null): boolean {
  if (threadRef === null) return false;
  return readTreeChatPanelStatus(threadRef.environmentId) === "on";
}
