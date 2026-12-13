import type { TreeNodeId } from "@t3tools/contracts";

import type { TreeCardComposerMode } from "./TreeChatCard";

export interface TreeChatCameraState {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface TreeChatThreadViewState {
  readonly camera: TreeChatCameraState;
  readonly framedCardWidth: number | null;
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
  framedCardWidth: null,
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

export function updateTreeChatViewCamera(scopeKey: string, camera: TreeChatCameraState): void {
  const existing = viewStateByThreadScope.get(scopeKey) ?? EMPTY_TREE_CHAT_VIEW_STATE;
  if (
    existing.camera.x === camera.x &&
    existing.camera.y === camera.y &&
    existing.camera.zoom === camera.zoom
  ) {
    return;
  }
  viewStateByThreadScope.set(scopeKey, { ...existing, camera });
}

export function updateTreeChatViewDraft(scopeKey: string, nodeId: string, draft: string): void {
  const existing = viewStateByThreadScope.get(scopeKey) ?? EMPTY_TREE_CHAT_VIEW_STATE;
  if (draft.length === 0) {
    if (!(nodeId in existing.draftByNodeId)) return;
    const nextDrafts: Record<string, string> = {};
    for (const [key, value] of Object.entries(existing.draftByNodeId)) {
      if (key !== nodeId) nextDrafts[key] = value;
    }
    viewStateByThreadScope.set(scopeKey, { ...existing, draftByNodeId: nextDrafts });
    return;
  }
  if (existing.draftByNodeId[nodeId] === draft) return;
  viewStateByThreadScope.set(scopeKey, {
    ...existing,
    draftByNodeId: { ...existing.draftByNodeId, [nodeId]: draft },
  });
}

export function updateTreeChatViewRootDraft(scopeKey: string, rootDraft: string): void {
  const existing = viewStateByThreadScope.get(scopeKey) ?? EMPTY_TREE_CHAT_VIEW_STATE;
  if (existing.rootDraft === rootDraft) return;
  viewStateByThreadScope.set(scopeKey, { ...existing, rootDraft });
}

export function resetTreeChatViewStore(): void {
  viewStateByThreadScope.clear();
}
