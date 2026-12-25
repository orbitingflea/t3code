import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { TreeNodeId } from "@t3tools/contracts/fork/treeChat";
import { create } from "zustand";

import type { DraftId } from "../../composerDraftStore";
import type { TreeCardComposerMode } from "./TreeChatCard";

export type TreeChatSubmissionTarget =
  | { readonly kind: "reply"; readonly nodeId: TreeNodeId }
  | { readonly kind: "root" };

export interface TreeChatCapturedSubmission {
  readonly draft: string;
  readonly quote: string | null;
  readonly draftOrigin: { readonly draftId: DraftId; readonly projectId: ProjectId } | null;
  readonly clientRequestId: string;
}

export const treeChatPendingSubmissions = new Map<string, TreeChatCapturedSubmission>();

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
const EMPTY_COMPOSERS: Readonly<Record<string, TreeCardComposerMode>> = {};

const EMPTY_TREE_CHAT_VIEW_STATE: TreeChatThreadViewState = {
  camera: DEFAULT_TREE_CHAT_CAMERA,
  framedCardWidth: null,
  focusedNodeId: null,
  composerByNodeId: EMPTY_COMPOSERS,
  draftByNodeId: {},
  rootComposerOpen: false,
  rootDraft: "",
  hideResolved: false,
};

const useTreeChatViewStore = create<{
  readonly byScope: Readonly<Record<string, TreeChatThreadViewState>>;
}>(() => ({ byScope: {} }));

function omitRecordKey<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): Readonly<Record<string, T>> {
  if (!(key in record)) return record;
  const next: Record<string, T> = {};
  for (const [entryKey, value] of Object.entries(record)) {
    if (entryKey !== key) next[entryKey] = value;
  }
  return next;
}

export function pruneRecordKeys<T>(
  record: Readonly<Record<string, T>>,
  liveIds: ReadonlyMap<TreeNodeId, unknown>,
): Readonly<Record<string, T>> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (liveIds.has(key as TreeNodeId)) next[key] = value;
    else changed = true;
  }
  return changed ? next : record;
}

function updateScopeState(
  scopeKey: string,
  updater: (current: TreeChatThreadViewState) => TreeChatThreadViewState,
): void {
  useTreeChatViewStore.setState((state) => {
    const current = state.byScope[scopeKey] ?? EMPTY_TREE_CHAT_VIEW_STATE;
    const next = updater(current);
    return next === current ? state : { byScope: { ...state.byScope, [scopeKey]: next } };
  });
}

function applyDraftValue(
  draftByNodeId: Readonly<Record<string, string>>,
  nodeId: string,
  draft: string,
): Readonly<Record<string, string>> {
  if (draft.length === 0) return omitRecordKey(draftByNodeId, nodeId);
  return draftByNodeId[nodeId] === draft ? draftByNodeId : { ...draftByNodeId, [nodeId]: draft };
}

export function readTreeChatViewState(scopeKey: string): TreeChatThreadViewState {
  return useTreeChatViewStore.getState().byScope[scopeKey] ?? EMPTY_TREE_CHAT_VIEW_STATE;
}

export function patchTreeChatViewState(
  scopeKey: string,
  patch: Partial<TreeChatThreadViewState>,
): void {
  updateScopeState(scopeKey, (current) => {
    const composerByNodeId =
      patch.composerByNodeId === undefined
        ? current.composerByNodeId
        : Object.keys(patch.composerByNodeId).length === 0
          ? EMPTY_COMPOSERS
          : patch.composerByNodeId;
    const next: TreeChatThreadViewState = { ...current, ...patch, composerByNodeId };
    const same =
      next.camera.x === current.camera.x &&
      next.camera.y === current.camera.y &&
      next.camera.zoom === current.camera.zoom &&
      next.framedCardWidth === current.framedCardWidth &&
      next.focusedNodeId === current.focusedNodeId &&
      next.composerByNodeId === current.composerByNodeId &&
      next.draftByNodeId === current.draftByNodeId &&
      next.rootComposerOpen === current.rootComposerOpen &&
      next.rootDraft === current.rootDraft &&
      next.hideResolved === current.hideResolved;
    return same ? current : next;
  });
}

export function updateTreeChatViewCamera(scopeKey: string, camera: TreeChatCameraState): void {
  patchTreeChatViewState(scopeKey, { camera });
}

export function openTreeChatComposer(
  scopeKey: string,
  nodeId: TreeNodeId,
  mode: TreeCardComposerMode,
  nextDraft?: string,
): void {
  updateScopeState(scopeKey, (current) => ({
    ...current,
    composerByNodeId: { ...current.composerByNodeId, [nodeId]: mode },
    draftByNodeId:
      nextDraft === undefined
        ? current.draftByNodeId
        : applyDraftValue(current.draftByNodeId, nodeId, nextDraft),
  }));
}

export function clearTreeChatComposerQuote(scopeKey: string, nodeId: TreeNodeId): void {
  updateScopeState(scopeKey, (current) => {
    const existing = current.composerByNodeId[nodeId];
    if (existing?.kind !== "reply" || existing.quote === null) return current;
    return {
      ...current,
      composerByNodeId: { ...current.composerByNodeId, [nodeId]: { kind: "reply", quote: null } },
    };
  });
}

export function clearTreeChatComposerIfUnchanged(
  scopeKey: string,
  target: TreeChatSubmissionTarget,
  expected: { readonly draft: string; readonly quote: string | null },
): boolean {
  let cleared = false;
  updateScopeState(scopeKey, (current) => {
    if (target.kind === "reply") {
      const mode = current.composerByNodeId[target.nodeId];
      if (
        mode?.kind !== "reply" ||
        mode.quote !== expected.quote ||
        (current.draftByNodeId[target.nodeId] ?? "") !== expected.draft
      )
        return current;
      cleared = true;
      return {
        ...current,
        composerByNodeId: omitRecordKey(current.composerByNodeId, target.nodeId),
        draftByNodeId: omitRecordKey(current.draftByNodeId, target.nodeId),
      };
    }
    if (current.rootDraft !== expected.draft) return current;
    cleared = true;
    return current.rootComposerOpen || current.rootDraft.length > 0
      ? { ...current, rootComposerOpen: false, rootDraft: "" }
      : current;
  });
  return cleared;
}

export function closeTreeChatComposer(scopeKey: string, nodeId: TreeNodeId): void {
  updateScopeState(scopeKey, (current) => {
    const composerByNodeId = omitRecordKey(current.composerByNodeId, nodeId);
    const draftByNodeId = omitRecordKey(current.draftByNodeId, nodeId);
    if (composerByNodeId === current.composerByNodeId && draftByNodeId === current.draftByNodeId) {
      return current;
    }
    return { ...current, composerByNodeId, draftByNodeId };
  });
}

export function updateTreeChatViewDraft(scopeKey: string, nodeId: string, draft: string): void {
  updateScopeState(scopeKey, (current) => {
    const draftByNodeId = applyDraftValue(current.draftByNodeId, nodeId, draft);
    return draftByNodeId === current.draftByNodeId ? current : { ...current, draftByNodeId };
  });
}

export function updateTreeChatViewRootDraft(scopeKey: string, rootDraft: string): void {
  patchTreeChatViewState(scopeKey, { rootDraft });
}

export function pruneTreeChatViewNodes(
  scopeKey: string,
  validNodes: ReadonlyMap<TreeNodeId, unknown>,
  closeRootComposer: boolean,
): void {
  updateScopeState(scopeKey, (current) => {
    const composerByNodeId = pruneRecordKeys(current.composerByNodeId, validNodes);
    const draftByNodeId = pruneRecordKeys(current.draftByNodeId, validNodes);
    const rootComposerOpen = closeRootComposer ? false : current.rootComposerOpen;
    if (
      composerByNodeId === current.composerByNodeId &&
      draftByNodeId === current.draftByNodeId &&
      rootComposerOpen === current.rootComposerOpen
    ) {
      return current;
    }
    return { ...current, composerByNodeId, draftByNodeId, rootComposerOpen };
  });
}

export const useTreeChatComposerMap = (scopeKey: string) =>
  useTreeChatViewStore((state) => state.byScope[scopeKey]?.composerByNodeId ?? EMPTY_COMPOSERS);

export const useTreeChatNodeDraft = (scopeKey: string, nodeId: string) =>
  useTreeChatViewStore((state) => state.byScope[scopeKey]?.draftByNodeId[nodeId] ?? "");

export const useTreeChatRootComposerOpen = (scopeKey: string) =>
  useTreeChatViewStore((state) => state.byScope[scopeKey]?.rootComposerOpen ?? false);

export const useTreeChatRootDraft = (scopeKey: string) =>
  useTreeChatViewStore((state) => state.byScope[scopeKey]?.rootDraft ?? "");

export function resetTreeChatViewStore(): void {
  treeChatPendingSubmissions.clear();
  useTreeChatViewStore.setState({ byScope: {} });
}
