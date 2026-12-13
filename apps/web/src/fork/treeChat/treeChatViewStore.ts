import type { TreeNodeId } from "@t3tools/contracts";

import type { TreeCardComposerMode } from "./TreeChatCard";

export interface TreeChatCameraState {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface TreeChatThreadViewState {
  readonly camera: TreeChatCameraState;
  readonly centered: boolean;
  readonly focusedNodeId: TreeNodeId | null;
  readonly composerByNodeId: Readonly<Record<string, TreeCardComposerMode>>;
  readonly draftByNodeId: Readonly<Record<string, string>>;
  readonly rootComposerOpen: boolean;
  readonly rootDraft: string;
  readonly hideResolved: boolean;
}

const DEFAULT_TREE_CHAT_CAMERA: TreeChatCameraState = { x: 0, y: 0, zoom: 1 };

const EMPTY_TREE_CHAT_VIEW_STATE: TreeChatThreadViewState = {
  camera: DEFAULT_TREE_CHAT_CAMERA,
  centered: false,
  focusedNodeId: null,
  composerByNodeId: {},
  draftByNodeId: {},
  rootComposerOpen: false,
  rootDraft: "",
  hideResolved: false,
};

const viewStateByThreadScope = new Map<string, TreeChatThreadViewState>();

export function readTreeChatViewState(scopeKey: string): TreeChatThreadViewState {
  return viewStateByThreadScope.get(scopeKey) ?? EMPTY_TREE_CHAT_VIEW_STATE;
}

export function writeTreeChatViewState(scopeKey: string, state: TreeChatThreadViewState): void {
  viewStateByThreadScope.set(scopeKey, state);
}

export function resetTreeChatViewStore(): void {
  viewStateByThreadScope.clear();
}
