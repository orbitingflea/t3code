import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TREE_CHAT_MAX_QUOTE_LENGTH,
  type TreeChatDeleteUserNodeInput,
  type TreeChatDispatchActionInput,
  type TreeChatEditUserNodeInput,
  type TreeChatExpandConsolidatedInput,
  type TreeChatNode,
  type TreeChatPostUserNodeInput,
  type TreeChatReportViewportInput,
  type TreeChatSetDoneOverrideInput,
  type TreeChatSetReactionInput,
  type TreeChatSnapshot,
  TreeNodeId,
} from "@t3tools/contracts/fork/treeChat";
import type * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

const mockState = vi.hoisted(() => ({
  treeChatPanel: true as boolean | undefined,
  snapshot: null as TreeChatSnapshot | null,
  posted: [] as Array<TreeChatPostUserNodeInput>,
  edited: [] as Array<TreeChatEditUserNodeInput>,
  reactions: [] as Array<TreeChatSetReactionInput>,
  doneOverrides: [] as Array<TreeChatSetDoneOverrideInput>,
  deletedUserNodes: [] as Array<TreeChatDeleteUserNodeInput>,
  expandedConsolidated: [] as Array<TreeChatExpandConsolidatedInput>,
  dispatchedActions: [] as Array<TreeChatDispatchActionInput>,
  reportedViewports: [] as Array<TreeChatReportViewportInput>,
  postFailNext: false,
  editFailNextMessage: null as string | null,
  nextSeq: 10,
  capabilityAtom: null as Atom.Writable<number> | null,
  snapshotAtom: null as Atom.Writable<number> | null,
}));

vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const versionAtom = ReactivityAtom.make(0);
  mockState.capabilityAtom = versionAtom;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() =>
        ReactivityAtom.make((get) => {
          get(versionAtom);
          return {
            homeDirectory: "/home/dev",
            availableEditors: [],
            environment: {
              capabilities:
                mockState.treeChatPanel === undefined
                  ? { repositoryIdentity: false }
                  : { repositoryIdentity: false, treeChatPanel: mockState.treeChatPanel },
              platform: { os: "linux" as const, arch: "x64" as const },
            },
          };
        })) as unknown as typeof actual.serverEnvironment.configValueAtom,
    },
  };
});

vi.mock(import("./treeChatState"), async (importOriginal) => {
  const actual = await importOriginal();
  const Cause = await import("effect/Cause");
  const { AsyncResult: ReactivityAsyncResult, Atom: ReactivityAtom } =
    await import("effect/reactivity");
  const { useAtomValue } = await import("@effect/atom-react");
  const versionAtom = ReactivityAtom.make(0);
  mockState.snapshotAtom = versionAtom;
  const liveAtom = ReactivityAtom.make((get) => {
    get(versionAtom);
    return mockState.snapshot === null
      ? ReactivityAsyncResult.initial()
      : ReactivityAsyncResult.success(mockState.snapshot);
  });
  const failResult = (message: string) =>
    ReactivityAsyncResult.failure(Cause.fail(new Error(message)));
  return {
    ...actual,
    useTreeChatSnapshot: (_threadRef: unknown, enabled: boolean) => {
      const value = useAtomValue(liveAtom);
      return enabled ? value : ReactivityAsyncResult.initial();
    },
    postTreeChatUserNode: (async (
      _environmentId: EnvironmentId,
      input: TreeChatPostUserNodeInput,
    ) => {
      mockState.posted.push(input);
      if (mockState.postFailNext) {
        mockState.postFailNext = false;
        return failResult("Simulated RPC failure");
      }
      const seq = mockState.nextSeq;
      mockState.nextSeq = seq + 1;
      const node: TreeChatNode = {
        id: TreeNodeId.make(`tc-user-${seq}`),
        threadId: input.threadId,
        parents: input.parentIds,
        role: "user",
        text: input.text,
        quote: input.quote ?? null,
        sourceRunId: null,
        editedFromId: input.editedFromId ?? null,
        createdAt: new Date(Date.UTC(2026, 11, 9, 2, 0, seq)).toISOString(),
        seq,
        reactions: [],
        doneOverride: null,
      };
      if (mockState.snapshot !== null) {
        mockState.snapshot = {
          ...mockState.snapshot,
          nodes: [...mockState.snapshot.nodes, node],
          latestSeq: seq,
        };
      }
      return { _tag: "Success" as const, value: { node, latestSeq: seq } };
    }) as unknown as typeof actual.postTreeChatUserNode,
    editTreeChatUserNode: (async (
      _environmentId: EnvironmentId,
      input: TreeChatEditUserNodeInput,
    ) => {
      mockState.edited.push(input);
      if (mockState.editFailNextMessage !== null) {
        const message = mockState.editFailNextMessage;
        mockState.editFailNextMessage = null;
        return failResult(message);
      }
      const current = mockState.snapshot;
      const existing = current?.nodes.find((candidate) => candidate.id === input.nodeId);
      if (current === null || existing === undefined) {
        return failResult("Card not found");
      }
      const updatedNode: TreeChatNode = { ...existing, text: input.text };
      mockState.snapshot = {
        ...current,
        nodes: current.nodes.map((candidate) =>
          candidate.id === input.nodeId ? updatedNode : candidate,
        ),
      };
      if (mockState.snapshotAtom !== null) {
        appAtomRegistry.set(
          mockState.snapshotAtom,
          appAtomRegistry.get(mockState.snapshotAtom) + 1,
        );
      }
      return {
        _tag: "Success" as const,
        value: { node: updatedNode, latestSeq: current.latestSeq },
      };
    }) as unknown as typeof actual.editTreeChatUserNode,
    setTreeChatReaction: (async (
      _environmentId: EnvironmentId,
      input: TreeChatSetReactionInput,
    ) => {
      mockState.reactions.push(input);
      const current = mockState.snapshot;
      const existing = current?.nodes.find((candidate) => candidate.id === input.nodeId);
      if (current === null || existing === undefined) {
        return failResult("Card not found");
      }
      const withoutUserEmoji = existing.reactions.filter(
        (reaction) => !(reaction.actor === "user" && reaction.emoji === input.emoji),
      );
      const nextReactions = input.active
        ? [
            ...withoutUserEmoji,
            {
              actor: "user" as const,
              emoji: input.emoji,
              createdAt: "2026-12-09T03:00:00.000Z",
            },
          ]
        : withoutUserEmoji;
      const updatedNode: TreeChatNode = { ...existing, reactions: nextReactions };
      mockState.snapshot = {
        ...current,
        nodes: current.nodes.map((candidate) =>
          candidate.id === input.nodeId ? updatedNode : candidate,
        ),
      };
      if (mockState.snapshotAtom !== null) {
        appAtomRegistry.set(
          mockState.snapshotAtom,
          appAtomRegistry.get(mockState.snapshotAtom) + 1,
        );
      }
      return {
        _tag: "Success" as const,
        value: { node: updatedNode, latestSeq: current.latestSeq },
      };
    }) as unknown as typeof actual.setTreeChatReaction,
    setTreeChatDoneOverride: (async (
      _environmentId: EnvironmentId,
      input: TreeChatSetDoneOverrideInput,
    ) => {
      mockState.doneOverrides.push(input);
      const current = mockState.snapshot;
      const existing = current?.nodes.find((candidate) => candidate.id === input.nodeId);
      if (current === null || existing === undefined) {
        return failResult("Card not found");
      }
      const updatedNode: TreeChatNode = { ...existing, doneOverride: input.doneOverride };
      mockState.snapshot = {
        ...current,
        nodes: current.nodes.map((candidate) =>
          candidate.id === input.nodeId ? updatedNode : candidate,
        ),
      };
      if (mockState.snapshotAtom !== null) {
        appAtomRegistry.set(
          mockState.snapshotAtom,
          appAtomRegistry.get(mockState.snapshotAtom) + 1,
        );
      }
      return {
        _tag: "Success" as const,
        value: { node: updatedNode, latestSeq: current.latestSeq },
      };
    }) as unknown as typeof actual.setTreeChatDoneOverride,
    deleteTreeChatUserNode: (async (_env: EnvironmentId, input: TreeChatDeleteUserNodeInput) => {
      mockState.deletedUserNodes.push(input);
      const cur = mockState.snapshot;
      if (!cur) return failResult("No snapshot");
      const nextSeq = cur.latestSeq + 1;
      mockState.snapshot = {
        ...cur,
        nodes: cur.nodes.filter((c) => c.id !== input.nodeId),
        latestSeq: nextSeq,
      };
      if (mockState.snapshotAtom) {
        appAtomRegistry.set(
          mockState.snapshotAtom,
          appAtomRegistry.get(mockState.snapshotAtom) + 1,
        );
      }
      return {
        _tag: "Success" as const,
        value: { deletedIds: [input.nodeId], updatedNodes: [], latestSeq: nextSeq },
      };
    }) as unknown as typeof actual.deleteTreeChatUserNode,
    expandTreeChatConsolidated: (async (
      _env: EnvironmentId,
      input: TreeChatExpandConsolidatedInput,
    ) => {
      mockState.expandedConsolidated.push(input);
      const cur = mockState.snapshot;
      if (!cur) return failResult("No snapshot");
      const nextSeq = cur.latestSeq + 1;
      const restoredIds: Array<TreeNodeId> = [];
      mockState.snapshot = {
        ...cur,
        nodes: cur.nodes
          .filter((c) => c.id !== input.nodeId)
          .map((c) => {
            if (c.consolidatedById !== input.nodeId) return c;
            restoredIds.push(c.id);
            return { ...c, consolidatedById: null };
          }),
        latestSeq: nextSeq,
      };
      if (mockState.snapshotAtom) {
        appAtomRegistry.set(
          mockState.snapshotAtom,
          appAtomRegistry.get(mockState.snapshotAtom) + 1,
        );
      }
      return {
        _tag: "Success" as const,
        value: { expandedNodeId: input.nodeId, restoredIds, latestSeq: nextSeq },
      };
    }) as unknown as typeof actual.expandTreeChatConsolidated,
    dispatchTreeChatAction: (async (_env: EnvironmentId, input: TreeChatDispatchActionInput) => {
      mockState.dispatchedActions.push(input);
      return {
        _tag: "Success" as const,
        value: { ok: true as const, action: input.action, nodeId: input.nodeId ?? null },
      };
    }) as unknown as typeof actual.dispatchTreeChatAction,
    reportTreeChatViewport: (async (_env: EnvironmentId, input: TreeChatReportViewportInput) => {
      mockState.reportedViewports.push(input);
      return { _tag: "Success" as const, value: { ok: true as const } };
    }) as unknown as typeof actual.reportTreeChatViewport,
  };
});

import { useClosedViewStore } from "../../closedViewStore";
import { shouldTypeToFocusComposer } from "../../components/chat/composerFocusRedirect";
import { createWorkspaceFocusController } from "../../lib/workspaceFocus";
import { useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadHasModeSurface, useModeSurfaceActions } from "../dashboard/dashboardSurface";
import { sanitizeDisabledTreeChatState } from "./treeChatCapability";
import { applyTreeChatStreamEvent } from "./treeChatState";
import { TreeChatPanel } from "./TreeChatPanel";
import { TreeChatTabIcon } from "./TreeChatTabIcon";
import { resetTreeChatViewStore } from "./treeChatViewStore";

const environmentId = EnvironmentId.make("env-tree-browser");
const threadId = ThreadId.make("thread-tree-browser");
const threadRef = scopeThreadRef(environmentId, threadId);

function bumpCapability(value: boolean | undefined) {
  mockState.treeChatPanel = value;
  if (mockState.capabilityAtom !== null) {
    appAtomRegistry.set(
      mockState.capabilityAtom,
      appAtomRegistry.get(mockState.capabilityAtom) + 1,
    );
  }
}

function setSnapshot(snapshot: TreeChatSnapshot | null) {
  mockState.snapshot = snapshot;
  if (mockState.snapshotAtom !== null) {
    appAtomRegistry.set(mockState.snapshotAtom, appAtomRegistry.get(mockState.snapshotAtom) + 1);
  }
}

function useTreeChatTestScope(): Disposable {
  const reset = () => {
    mockState.posted = [];
    mockState.edited = [];
    mockState.reactions = [];
    mockState.doneOverrides = [];
    mockState.deletedUserNodes = [];
    mockState.expandedConsolidated = [];
    mockState.dispatchedActions = [];
    mockState.reportedViewports = [];
    mockState.postFailNext = false;
    mockState.editFailNextMessage = null;
    mockState.nextSeq = 10;
    mockState.snapshot = null;
    bumpCapability(true);
    window.localStorage.clear();
    resetTreeChatViewStore();
    useRightPanelStore.setState({ byThreadKey: {} });
    useClosedViewStore.setState({ entries: [] });
  };
  reset();
  return { [Symbol.dispose]: reset };
}

function ModeActionsProbe() {
  const actions = useModeSurfaceActions(threadRef);
  return (
    <div data-testid="mode-actions">
      {actions.map((action) => (
        <span key={action.id} data-action-id={action.id} data-shortcut={action.shortcut}>
          {action.label}
        </span>
      ))}
    </div>
  );
}

function dragPanCanvas(panelEl: HTMLElement, dx: number, dy: number, pointerId = 11) {
  const startX = 20;
  const startY = 20;
  panelEl.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      pointerId,
      pointerType: "mouse",
      button: 0,
      clientX: startX,
      clientY: startY,
    }),
  );
  panelEl.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerId,
      pointerType: "mouse",
      clientX: startX + dx,
      clientY: startY + dy,
    }),
  );
  panelEl.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      pointerId,
      pointerType: "mouse",
      button: 0,
      clientX: startX + dx,
      clientY: startY + dy,
    }),
  );
}

describe("TreeChatPanel browser behavior", () => {
  it("hides Tree from + menu and sanitizes persisted right-panel/closed-view state when disabled", async () => {
    using _scope = useTreeChatTestScope();
    bumpCapability(false);
    expect(threadHasModeSurface(threadRef, "tree-chat")).toBe(false);

    useRightPanelStore.getState().open(threadRef, "taskboard");
    useRightPanelStore.getState().open(threadRef, "tree-chat");
    useClosedViewStore.getState().remember({
      kind: "panel-tab",
      threadRef,
      surface: { id: "tree-chat", kind: "tree-chat" },
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ModeActionsProbe />
      </RegistryContext.Provider>,
    );
    expect(screen.container.querySelector('[data-action-id="tree-chat"]')).toBeNull();

    sanitizeDisabledTreeChatState(environmentId);
    const panel = useRightPanelStore.getState().byThreadKey[`${environmentId}:${threadId}`];
    expect(panel?.surfaces.some((surface) => surface.kind === "tree-chat")).toBe(false);
    expect(panel?.activeSurfaceId).toBe("taskboard");
    expect(
      useClosedViewStore
        .getState()
        .entries.some((entry) => entry.kind === "panel-tab" && entry.surface.kind === "tree-chat"),
    ).toBe(false);

    await act(async () => {
      bumpCapability(true);
    });
    expect(threadHasModeSurface(threadRef, "tree-chat")).toBe(true);
    const treeAction = screen.container.querySelector('[data-action-id="tree-chat"]');
    expect(treeAction?.textContent).toBe("Tree");
    expect(treeAction?.getAttribute("data-shortcut")).toBe("G");
  });

  it("renders top-down cards, expands on click, collapses on canvas blur, and supports quote/sibling/edit replies", async () => {
    using _scope = useTreeChatTestScope();
    const longParagraph = Array.from(
      { length: 20 },
      (_, index) =>
        `Line ${index + 1}: Detailed architectural tradeoff note for branch evaluation.`,
    ).join("\n\n");

    const rootId = TreeNodeId.make("tc-root");
    const childId = TreeNodeId.make("tc-child");
    setSnapshot({
      threadId,
      latestSeq: 2,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "user",
          text: "Compare branching strategies for our canvas",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: childId,
          threadId,
          parents: [rootId],
          role: "assistant",
          text: longParagraph,
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:05.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "900px", height: "640px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const rootCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;
    const childCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${childId}"]`)!;
    expect(rootCard).not.toBeNull();
    expect(childCard).not.toBeNull();

    // Top-down layout: child sits strictly below root.
    const rootRect = rootCard.getBoundingClientRect();
    const childRect = childCard.getBoundingClientRect();
    expect(childRect.top).toBeGreaterThan(rootRect.bottom);

    // Click overflowing assistant card -> expands completely in place from landscape resting height.
    const collapsedHeight = childCard
      .querySelector('[data-slot="tree-chat-card-body"]')!
      .getBoundingClientRect().height;
    expect(collapsedHeight).toBeLessThanOrEqual(230);
    expect(childCard.querySelector('[data-slot="tree-chat-card-fade"]')).not.toBeNull();
    expect(childCard.querySelector('[data-slot="tree-chat-card-expand-cue"]')).toBeNull();

    await userEvent.click(childCard);
    expect(childCard.getAttribute("data-expanded")).toBe("true");
    expect(childCard.querySelector('[data-slot="tree-chat-card-fade"]')).toBeNull();
    const expandedHeight = childCard
      .querySelector('[data-slot="tree-chat-card-body"]')!
      .getBoundingClientRect().height;
    expect(expandedHeight).toBeGreaterThan(collapsedHeight + 40);

    // Select text inside the expanded card -> floating "Reply to quote" opens inline composer with quote.
    const paragraphEl = childCard.querySelector("p")!;
    const textNode = paragraphEl.firstChild!;
    await act(async () => {
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, Math.min(28, (textNode.textContent ?? "").length));
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      childCard.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });

    const quoteButton = await vi.waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>('[data-slot="tree-chat-quote-action"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await userEvent.click(quoteButton);

    const composerInput = childCard.querySelector<HTMLTextAreaElement>(
      '[data-slot="tree-chat-composer-input"]',
    )!;
    await userEvent.type(composerInput, "Explain this point further");
    await userEvent.click(
      childCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-composer-submit"]')!,
    );

    expect(mockState.posted).toHaveLength(1);
    expect(mockState.posted[0]?.parentIds).toEqual([childId]);
    expect(mockState.posted[0]?.quote).toContain("Line 1:");
    expect(mockState.posted[0]?.text).toBe("Explain this point further");

    // Rapid second sibling reply under the same parent card without waiting.
    await userEvent.click(
      childCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-reply-trigger"]')!,
    );
    const secondInput = childCard.querySelector<HTMLTextAreaElement>(
      '[data-slot="tree-chat-composer-input"]',
    )!;
    await userEvent.type(secondInput, "Second sibling question");
    await userEvent.click(
      childCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-composer-submit"]')!,
    );
    expect(mockState.posted).toHaveLength(2);
    expect(mockState.posted[1]?.parentIds).toEqual([childId]);
    expect(mockState.posted[1]?.text).toBe("Second sibling question");

    // Recenter brings rootCard back into view after composer reveal panned down, then edit in place.
    await userEvent.click(
      screen.container.querySelector<HTMLButtonElement>(
        '[data-slot="tree-chat-recenter-trigger"]',
      )!,
    );
    await vi.waitFor(() => {
      expect(rootCard.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    });
    const nodeCountBeforeEdit = mockState.snapshot!.nodes.length;
    await userEvent.click(rootCard);
    await userEvent.click(
      rootCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-edit-trigger"]')!,
    );
    const editInput = rootCard.querySelector<HTMLTextAreaElement>(
      '[data-slot="tree-chat-composer-input"]',
    )!;
    expect(editInput.value).toBe("Compare branching strategies for our canvas");
    await userEvent.clear(editInput);
    await userEvent.type(editInput, "Compare branching strategies for mobile and desktop");
    await userEvent.click(
      rootCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-edit-trigger"]')!,
    );
    expect(editInput.value).toBe("Compare branching strategies for mobile and desktop");
    await userEvent.click(
      rootCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-composer-submit"]')!,
    );

    expect(mockState.posted).toHaveLength(2);
    expect(mockState.edited).toHaveLength(1);
    expect(mockState.edited[0]?.nodeId).toBe(rootId);
    expect(mockState.edited[0]?.text).toBe("Compare branching strategies for mobile and desktop");
    expect(mockState.snapshot!.nodes).toHaveLength(nodeCountBeforeEdit);
    expect(rootCard.textContent).toContain("Compare branching strategies for mobile and desktop");

    // Single-clicking empty canvas keeps focused card expanded and its bottom icon bar visible;
    // double-clicking empty canvas collapses focus cleanly.
    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    const tapEmptyCanvas = async (pointerId: number) => {
      await act(async () => {
        window.getSelection()?.removeAllRanges();
        panelEl.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerId,
            clientX: 20,
            clientY: 20,
          }),
        );
        panelEl.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            button: 0,
            pointerId,
            clientX: 20,
            clientY: 20,
          }),
        );
      });
    };
    await tapEmptyCanvas(1);
    expect(rootCard.getAttribute("data-expanded")).toBe("true");
    expect(rootCard.querySelector('[data-slot="tree-chat-card-actions"]')).not.toBeNull();
    await tapEmptyCanvas(2);
    expect(rootCard.getAttribute("data-expanded")).toBe("false");
    expect(childCard.getAttribute("data-expanded")).toBe("false");
  });

  it("shows read-only emerald dot on tab and never hijacks camera when Agent posts a card", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-r1");
    setSnapshot({
      threadId,
      latestSeq: 1,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "user",
          text: "Start exploration",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "800px", height: "500px", display: "flex", flexDirection: "column" }}>
          <div className="relative inline-flex" data-testid="tab-icon">
            <TreeChatTabIcon threadRef={threadRef} />
          </div>
          <TreeChatPanel threadRef={threadRef} visible={false} />
        </div>
      </RegistryContext.Provider>,
    );

    // Seeded at seq 1 -> no unread dot yet.
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).toBeNull();

    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    const cameraBefore = {
      x: panelEl.getAttribute("data-camera-x"),
      y: panelEl.getAttribute("data-camera-y"),
      zoom: panelEl.getAttribute("data-camera-zoom"),
    };

    // Agent posts a new card -> emerald dot appears on tab AND camera does NOT move.
    await act(async () => {
      setSnapshot({
        threadId,
        latestSeq: 2,
        compactions: [],
        nodes: [
          ...mockState.snapshot!.nodes,
          {
            id: TreeNodeId.make("tc-a1"),
            threadId,
            parents: [rootId],
            role: "assistant",
            text: "New assistant analysis card",
            quote: null,
            sourceRunId: null,
            editedFromId: null,
            createdAt: "2026-12-09T01:00:10.000Z",
            seq: 2,
            reactions: [],
            doneOverride: null,
          },
        ],
      });
    });

    const dot = screen.container.querySelector('[data-slot="tree-chat-tab-unread"]');
    expect(dot).not.toBeNull();
    expect(dot?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.container.querySelector('[data-testid="tab-icon"]')?.textContent).toContain(
      "New tree reply",
    );
    expect(panelEl.getAttribute("data-camera-x")).toBe(cameraBefore.x);
    expect(panelEl.getAttribute("data-camera-y")).toBe(cameraBefore.y);
    expect(panelEl.getAttribute("data-camera-zoom")).toBe(cameraBefore.zoom);
  });

  it("places quote-reply clear of line-1 text, clamps oversized quotes, and keeps draft when clearing quote", async () => {
    using _scope = useTreeChatTestScope();
    const oversized = "Q".repeat(TREE_CHAT_MAX_QUOTE_LENGTH + 250);
    const rootId = TreeNodeId.make("tc-quote-root");
    setSnapshot({
      threadId,
      latestSeq: 1,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "assistant",
          text: `收到，右侧 Tree Chat 可以正常联通。\n\n${oversized}`,
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "900px", height: "640px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const card = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;
    await userEvent.click(card);

    // Select line-1 text inside the card.
    const firstParagraph = card.querySelector("p")!;
    const textNode = firstParagraph.firstChild!;
    let rangeRect!: DOMRect;
    await act(async () => {
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, (textNode.textContent ?? "").length);
      rangeRect = range.getBoundingClientRect();
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      card.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });

    const quoteButton = await vi.waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>('[data-slot="tree-chat-quote-action"]');
      expect(el).not.toBeNull();
      return el!;
    });

    // Quote button must not overlap the selected line-1 text vertically.
    const btnRect = quoteButton.getBoundingClientRect();
    const overlapsVertically =
      btnRect.bottom > rangeRect.top + 1 && btnRect.top < rangeRect.bottom - 1;
    expect(overlapsVertically).toBe(false);

    // Click quote button, type a draft, then click "Clear quote" -> draft must remain intact.
    await userEvent.click(quoteButton);
    const input = card.querySelector<HTMLTextAreaElement>(
      '[data-slot="tree-chat-composer-input"]',
    )!;
    await userEvent.type(input, "Keep this draft text");
    const clearButton = card.querySelector<HTMLButtonElement>('button[aria-label="Clear quote"]')!;
    await userEvent.click(clearButton);

    const inputAfterClear = card.querySelector<HTMLTextAreaElement>(
      '[data-slot="tree-chat-composer-input"]',
    )!;
    expect(inputAfterClear.value).toBe("Keep this draft text");

    // Selecting > TREE_CHAT_MAX_QUOTE_LENGTH characters clamps the submitted quote.
    const secondParagraph = card.querySelectorAll("p")[1]!;
    const longNode = secondParagraph.firstChild!;
    await act(async () => {
      const range = document.createRange();
      range.setStart(longNode, 0);
      range.setEnd(longNode, (longNode.textContent ?? "").length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      card.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    const longQuoteButton = await vi.waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>('[data-slot="tree-chat-quote-action"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await userEvent.click(longQuoteButton);
    await userEvent.click(
      card.querySelector<HTMLButtonElement>('[data-slot="tree-chat-composer-submit"]')!,
    );
    await vi.waitFor(() => expect(mockState.posted).toHaveLength(1));
    expect(mockState.posted[0]?.quote?.length).toBeLessThanOrEqual(TREE_CHAT_MAX_QUOTE_LENGTH);
  });

  it("shows quote-reply on triple-click of single/last paragraphs and drags past card bottom without selecting action chrome", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-triple-root");
    const childId = TreeNodeId.make("tc-triple-child");
    const singleParagraph = "Single paragraph user message for triple-click quote.";
    const lastParagraph = "Final paragraph right above the action bar.";
    setSnapshot({
      threadId,
      latestSeq: 2,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "user",
          text: singleParagraph,
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: childId,
          threadId,
          parents: [rootId],
          role: "assistant",
          text: `First paragraph inside assistant card.\n\n${lastParagraph}`,
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:10.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "900px", height: "640px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const rootCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;
    const childCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${childId}"]`)!;

    // 1. Triple-click the only paragraph of an unfocused single-paragraph user card.
    const rootP = rootCard.querySelector<HTMLElement>('[data-slot="tree-chat-card-body"] p')!;
    window.getSelection()?.removeAllRanges();
    await userEvent.tripleClick(rootP, { position: { x: 40, y: 8 } });

    const rootQuoteBtn = await vi.waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>('[data-slot="tree-chat-quote-action"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await userEvent.click(rootQuoteBtn);
    const rootComposer = rootCard.querySelector<HTMLElement>(
      '[data-slot="tree-chat-inline-composer"]',
    )!;
    expect(rootComposer.textContent).toContain(singleParagraph);
    expect(rootComposer.textContent).not.toContain("Reply\n");
    await userEvent.keyboard("{Escape}");

    // 2. Focus the multi-paragraph assistant card and triple-click its final paragraph.
    await userEvent.click(childCard);
    expect(childCard.getAttribute("data-focused")).toBe("true");
    const childParagraphs = childCard.querySelectorAll<HTMLElement>(
      '[data-slot="tree-chat-card-body"] p',
    );
    const childLastP = childParagraphs[childParagraphs.length - 1]!;
    window.getSelection()?.removeAllRanges();
    await userEvent.tripleClick(childLastP, { position: { x: 40, y: 8 } });

    const lastQuoteBtn = await vi.waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>('[data-slot="tree-chat-quote-action"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await userEvent.click(lastQuoteBtn);
    const childComposer = childCard.querySelector<HTMLElement>(
      '[data-slot="tree-chat-inline-composer"]',
    )!;
    expect(childComposer.textContent).toContain(lastParagraph);
    await userEvent.keyboard("{Escape}");

    // 3. Drag from the last paragraph past the body bottom into the focused action bar.
    const pRect = childLastP.getBoundingClientRect();
    const articleRect = childCard.querySelector("article")!.getBoundingClientRect();
    const startCoords = { x: Math.round(pRect.left + 12), y: Math.round(pRect.top + 8) };
    const endCoords = { x: Math.round(pRect.right - 8), y: Math.round(articleRect.bottom - 4) };
    window.getSelection()?.removeAllRanges();
    await userEvent.pointer([{ coords: startCoords }, { keys: "[MouseLeft>]" }]);
    try {
      await userEvent.pointer({
        coords: { x: Math.round((startCoords.x + endCoords.x) / 2), y: startCoords.y },
      });
      await userEvent.pointer({ coords: endCoords });
    } finally {
      await userEvent.pointer({ keys: "[/MouseLeft]" });
    }

    const draggedSelection = window.getSelection()?.toString() ?? "";
    expect(draggedSelection).toContain("paragraph right above");
    expect(draggedSelection).not.toContain("Reply");
    expect(draggedSelection).not.toContain("React");

    const dragQuoteBtn = await vi.waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>('[data-slot="tree-chat-quote-action"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await userEvent.click(dragQuoteBtn);
    const dragComposer = childCard.querySelector<HTMLElement>(
      '[data-slot="tree-chat-inline-composer"]',
    )!;
    expect(dragComposer.textContent).toContain("paragraph right above");
    expect(dragComposer.textContent).not.toContain("React");
    await userEvent.keyboard("{Escape}");

    // 4. A real cross-card selection spanning two card bodies must not show quote-reply.
    await act(async () => {
      const range = document.createRange();
      range.setStart(rootP.firstChild!, 0);
      range.setEnd(childLastP.firstChild!, 10);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      childCard.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    expect(document.querySelector('[data-slot="tree-chat-quote-action"]')).toBeNull();
  });

  it("zooms around cursor on plain and Ctrl/Cmd wheel, yields to scrollable descendants, and ignores NaN deltas", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-wheel-root");
    const longParagraphs = Array.from(
      { length: 45 },
      (_, index) => `Paragraph ${index + 1}: Scrollable expanded body content for wheel checks.`,
    ).join("\n\n");
    const wideTable = [
      "| ColumnAlpha | ColumnBravo | ColumnCharlie | ColumnDelta | ColumnEcho | ColumnFoxtrot |",
      "| --- | --- | --- | --- | --- | --- |",
      "| Value123456 | Value234567 | Value345678 | Value456789 | Value567890 | Value678901 |",
    ].join("\n");
    const wideCode = `\`\`\`ts\n${"const veryLongIdentifierName = 1234567890; ".repeat(12)}\n\`\`\``;
    setSnapshot({
      threadId,
      latestSeq: 1,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "assistant",
          text: `${wideCode}\n\n${wideTable}\n\n${longParagraphs}`,
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "900px", height: "640px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    const stageEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-stage"]')!;
    const cardEl = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;
    const rect = panelEl.getBoundingClientRect();

    // At rest at 100%, stage stays un-composited with a 2D translate (no will-change, no translate3d, no scale).
    expect(window.getComputedStyle(stageEl).willChange).toBe("auto");
    expect(stageEl.style.transform).toMatch(/^translate\(/);
    expect(stageEl.style.transform).not.toContain("scale(");

    // Plain mouse wheel on empty canvas zooms in around cursor without Ctrl/Cmd.
    const xBeforePlain = Number(panelEl.getAttribute("data-camera-x"));
    const yBeforePlain = Number(panelEl.getAttribute("data-camera-y"));
    const zoomBeforePlain = Number(panelEl.getAttribute("data-camera-zoom"));
    const cursorClientX = rect.left + 260;
    const cursorClientY = rect.top + 180;
    const cursorX = cursorClientX - rect.left;
    const cursorY = cursorClientY - rect.top;
    const anchorWorldX = (cursorX - xBeforePlain) / zoomBeforePlain;
    const anchorWorldY = (cursorY - yBeforePlain) / zoomBeforePlain;

    const plainZoomIn = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: -120,
      clientX: cursorClientX,
      clientY: cursorClientY,
    });
    await act(async () => {
      panelEl.dispatchEvent(plainZoomIn);
    });
    expect(plainZoomIn.defaultPrevented).toBe(true);
    // Active wheel gesture promotes stage to composited 3D transform and uses halved sensitivity (~1.16x for deltaY=-120).
    expect(stageEl.style.willChange).toBe("transform");
    expect(stageEl.style.transform).toMatch(/^translate3d\(/);
    const zoomAfterPlainIn = Number(panelEl.getAttribute("data-camera-zoom"));
    const xAfterPlainIn = Number(panelEl.getAttribute("data-camera-x"));
    const yAfterPlainIn = Number(panelEl.getAttribute("data-camera-y"));
    expect(zoomAfterPlainIn).toBe(Number(Math.exp(120 * 0.00125).toFixed(2)));
    expect(Math.abs(anchorWorldX * zoomAfterPlainIn + xAfterPlainIn - cursorX)).toBeLessThanOrEqual(
      3,
    );
    expect(Math.abs(anchorWorldY * zoomAfterPlainIn + yAfterPlainIn - cursorY)).toBeLessThanOrEqual(
      3,
    );

    // After wheel settle delay, stage drops will-change and reverts to crisp 2D transform.
    await vi.waitFor(() => {
      expect(stageEl.style.willChange).toBe("");
      expect(window.getComputedStyle(stageEl).willChange).toBe("auto");
      expect(stageEl.style.transform).toMatch(/^translate\([^)]+\) scale\(/);
    });

    // Drag pan promotes stage while moving and de-composites on release even when returning to the start point.
    await act(async () => {
      panelEl.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 71,
          pointerType: "mouse",
          button: 0,
          clientX: 40,
          clientY: 40,
        }),
      );
      panelEl.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 71,
          pointerType: "mouse",
          clientX: 90,
          clientY: 70,
        }),
      );
    });
    expect(stageEl.style.willChange).toBe("transform");
    expect(stageEl.style.transform).toMatch(/^translate3d\(/);
    await act(async () => {
      panelEl.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 71,
          pointerType: "mouse",
          clientX: 40,
          clientY: 40,
        }),
      );
      panelEl.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 71,
          pointerType: "mouse",
          button: 0,
          clientX: 40,
          clientY: 40,
        }),
      );
    });
    expect(stageEl.style.willChange).toBe("");
    expect(window.getComputedStyle(stageEl).willChange).toBe("auto");
    expect(stageEl.style.transform).toMatch(/^translate\(/);
    expect(stageEl.style.transform).not.toContain("translate3d");

    // Plain mouse wheel down zooms out.
    const plainZoomOut = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 160,
      clientX: cursorClientX,
      clientY: cursorClientY,
    });
    await act(async () => {
      panelEl.dispatchEvent(plainZoomOut);
    });
    expect(plainZoomOut.defaultPrevented).toBe(true);
    expect(Number(panelEl.getAttribute("data-camera-zoom"))).toBeLessThan(zoomAfterPlainIn);

    // Ctrl+wheel and Cmd+wheel still zoom and call preventDefault().
    const zoomBeforeCtrl = Number(panelEl.getAttribute("data-camera-zoom"));
    const ctrlZoomEvent = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: -120,
      clientX: rect.left + 400,
      clientY: rect.top + 300,
    });
    await act(async () => {
      panelEl.dispatchEvent(ctrlZoomEvent);
    });
    expect(ctrlZoomEvent.defaultPrevented).toBe(true);
    const zoomAfterCtrl = Number(panelEl.getAttribute("data-camera-zoom"));
    expect(zoomAfterCtrl).toBeGreaterThan(zoomBeforeCtrl);

    const metaZoomEvent = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      metaKey: true,
      deltaY: 120,
      clientX: rect.left + 400,
      clientY: rect.top + 300,
    });
    await act(async () => {
      panelEl.dispatchEvent(metaZoomEvent);
    });
    expect(metaZoomEvent.defaultPrevented).toBe(true);
    expect(Number(panelEl.getAttribute("data-camera-zoom"))).toBeLessThan(zoomAfterCtrl);

    // NaN wheel delta must never poison camera coordinates.
    const xBeforeNaN = panelEl.getAttribute("data-camera-x");
    const yBeforeNaN = panelEl.getAttribute("data-camera-y");
    const zoomBeforeNaN = panelEl.getAttribute("data-camera-zoom");
    await act(async () => {
      const nanWheel = new WheelEvent("wheel", { bubbles: true, cancelable: true });
      Object.defineProperty(nanWheel, "deltaX", { value: Number.NaN });
      Object.defineProperty(nanWheel, "deltaY", { value: Number.NaN });
      panelEl.dispatchEvent(nanWheel);
    });
    expect(panelEl.getAttribute("data-camera-x")).toBe(xBeforeNaN);
    expect(panelEl.getAttribute("data-camera-y")).toBe(yBeforeNaN);
    expect(panelEl.getAttribute("data-camera-zoom")).toBe(zoomBeforeNaN);

    // Expanded cards show their full height without an inner vertical scrollbar, so vertical wheel
    // zooms the canvas smoothly while horizontal swipes pan horizontally without changing zoom.
    await userEvent.click(cardEl);
    const bodyEl = cardEl.querySelector<HTMLElement>('[data-slot="tree-chat-card-body"]')!;
    expect(bodyEl.getBoundingClientRect().height).toBeGreaterThan(960);

    // Pure and predominantly horizontal wheel swipes on empty canvas pan horizontally without changing zoom.
    const xBeforeHoriz = Number(panelEl.getAttribute("data-camera-x"));
    const zoomBeforeHoriz = panelEl.getAttribute("data-camera-zoom");
    const horizWheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaX: 60,
      deltaY: 0,
      clientX: rect.left + 40,
      clientY: rect.top + 40,
    });
    await act(async () => {
      panelEl.dispatchEvent(horizWheel);
    });
    expect(horizWheel.defaultPrevented).toBe(true);
    expect(Number(panelEl.getAttribute("data-camera-x"))).toBe(xBeforeHoriz - 60);
    expect(panelEl.getAttribute("data-camera-zoom")).toBe(zoomBeforeHoriz);

    const tiltedHorizWheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaX: 45,
      deltaY: 12,
      clientX: rect.left + 40,
      clientY: rect.top + 40,
    });
    await act(async () => {
      panelEl.dispatchEvent(tiltedHorizWheel);
    });
    expect(tiltedHorizWheel.defaultPrevented).toBe(true);
    expect(Number(panelEl.getAttribute("data-camera-x"))).toBe(xBeforeHoriz - 105);
    expect(panelEl.getAttribute("data-camera-zoom")).toBe(zoomBeforeHoriz);

    // Ctrl+wheel over a scrollable expanded card body still zooms canvas (overrides descendant).
    const zoomBeforeCtrlBody = Number(panelEl.getAttribute("data-camera-zoom"));
    const ctrlBodyZoom = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      deltaY: 120,
      clientX: rect.left + 450,
      clientY: rect.top + 200,
    });
    await act(async () => {
      bodyEl.dispatchEvent(ctrlBodyZoom);
    });
    expect(ctrlBodyZoom.defaultPrevented).toBe(true);
    expect(Number(panelEl.getAttribute("data-camera-zoom"))).toBeLessThan(zoomBeforeCtrlBody);

    // Horizontal wheel over a scrollable table viewport yields to horizontal scroll (no preventDefault).
    const tableViewport = cardEl.querySelector<HTMLElement>(
      '.chat-markdown-table-container [data-slot="scroll-area-viewport"]',
    )!;
    expect(tableViewport).not.toBeNull();
    expect(tableViewport.scrollWidth).toBeGreaterThan(tableViewport.clientWidth + 1);
    const tableWheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaX: 40,
      deltaY: 0,
    });
    await act(async () => {
      tableViewport.dispatchEvent(tableWheel);
    });
    expect(tableWheel.defaultPrevented).toBe(false);

    // Horizontal wheel over a scrollable <pre> yields to horizontal scroll.
    const wrapToggle = cardEl.querySelector<HTMLButtonElement>(
      'button[aria-label="Disable line wrap"]',
    );
    if (wrapToggle) {
      await userEvent.click(wrapToggle);
    }
    const preEl = cardEl.querySelector<HTMLElement>("pre");
    expect(preEl).not.toBeNull();
    expect(preEl!.scrollWidth).toBeGreaterThan(preEl!.clientWidth + 1);
    const preWheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaX: 40,
      deltaY: 0,
    });
    await act(async () => {
      preEl!.dispatchEvent(preWheel);
    });
    expect(preWheel.defaultPrevented).toBe(false);

    // Pan canvas up to bring the bottom Reply button of the fully expanded card into the 640px viewport.
    const replyBtn = cardEl.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-reply-trigger"]',
    )!;
    const replyTop = replyBtn.getBoundingClientRect().top;
    const panelBottom = panelEl.getBoundingClientRect().bottom;
    if (replyTop > panelBottom - 80) {
      const panUp = Math.ceil(replyTop - (panelBottom - 160));
      await act(async () => {
        dragPanCanvas(panelEl, 0, -panUp, 15);
      });
    }

    // Vertical wheel over an overflowing <textarea> yields to textarea scroll (no zoom).
    await userEvent.click(replyBtn);
    const textareaEl = cardEl.querySelector<HTMLTextAreaElement>(
      '[data-slot="tree-chat-composer-input"]',
    )!;
    await userEvent.fill(
      textareaEl,
      "Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7\nLine 8",
    );
    expect(textareaEl.scrollHeight).toBeGreaterThan(textareaEl.clientHeight + 1);
    textareaEl.scrollTop = 0;
    const zoomBeforeTextarea = panelEl.getAttribute("data-camera-zoom");
    const textareaWheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 80,
    });
    await act(async () => {
      textareaEl.dispatchEvent(textareaWheel);
    });
    expect(textareaWheel.defaultPrevented).toBe(false);
    expect(panelEl.getAttribute("data-camera-zoom")).toBe(zoomBeforeTextarea);
  });

  it("defaults initial camera zoom to 1.0 whenever viewport fits a single card and shrinks only below card width", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-zoom-root");
    const branchNodes: Array<TreeChatNode> = [
      {
        id: rootId,
        threadId,
        parents: [],
        role: "user",
        text: "Compare four parallel branches at 1:1 text scale",
        quote: null,
        sourceRunId: null,
        editedFromId: null,
        createdAt: "2026-12-09T01:00:00.000Z",
        seq: 1,
        reactions: [],
        doneOverride: null,
      },
      ...Array.from({ length: 4 }, (_, index) => ({
        id: TreeNodeId.make(`tc-zoom-b${index + 1}`),
        threadId,
        parents: [rootId],
        role: "assistant" as const,
        text: `Branch ${index + 1} response with standard main-chat typography.`,
        quote: null,
        sourceRunId: null,
        editedFromId: null,
        createdAt: `2026-12-09T01:00:0${index + 1}.000Z`,
        seq: index + 2,
        reactions: [],
        doneOverride: null,
      })),
    ];
    setSnapshot({
      threadId,
      latestSeq: branchNodes.length,
      compactions: [],
      nodes: branchNodes,
    });

    const cases: ReadonlyArray<{
      readonly width: number;
      readonly height: number;
      readonly expectedZoom: string;
      readonly expectedCardWidth: number;
    }> = [
      // Wide desktop (1280px) with 4-branch tree wider than viewport -> stays 1.00 at 420px card.
      { width: 1280, height: 800, expectedZoom: "1.00", expectedCardWidth: 420 },
      // Narrow desktop right-panel (560px) -> stays 1.00 at 420px card.
      { width: 560, height: 800, expectedZoom: "1.00", expectedCardWidth: 420 },
      // Phone viewport (361px) -> responsive card width (337px) at crisp 1.00 zoom.
      { width: 361, height: 662, expectedZoom: "1.00", expectedCardWidth: 337 },
      // Narrow phone viewport (342px) -> responsive card width (318px) at crisp 1.00 zoom.
      { width: 342, height: 662, expectedZoom: "1.00", expectedCardWidth: 318 },
      // Ultra-narrow viewport (300px < 296 + 24) -> clamps card width to 296 and shrinks zoom.
      { width: 300, height: 662, expectedZoom: "0.93", expectedCardWidth: 296 },
    ];

    for (const testCase of cases) {
      resetTreeChatViewStore();
      await using screen = await render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <div
            style={{
              width: `${testCase.width}px`,
              height: `${testCase.height}px`,
              display: "flex",
            }}
          >
            <TreeChatPanel threadRef={threadRef} visible={true} />
          </div>
        </RegistryContext.Provider>,
      );

      const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
      expect(panelEl.getAttribute("data-camera-zoom")).toBe(testCase.expectedZoom);

      const rootCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;
      const panelRect = panelEl.getBoundingClientRect();
      const rootRect = rootCard.getBoundingClientRect();
      // First root card fits within viewport horizontally without clipping.
      expect(rootRect.left).toBeGreaterThanOrEqual(panelRect.left + 8);
      expect(rootRect.right).toBeLessThanOrEqual(panelRect.right - 8);
      if (testCase.expectedZoom === "1.00") {
        expect(Math.round(rootRect.width)).toBe(testCase.expectedCardWidth);
      }
    }
  });

  it("avoids loading empty-composer flash, preserves drafts on RPC failure/unmount, and guards IME Enter", async () => {
    using _scope = useTreeChatTestScope();

    // While snapshot is null (loading), empty-tree composer must not flash.
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "900px", height: "640px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );
    expect(screen.container.querySelector('[data-slot="tree-chat-empty"]')).toBeNull();

    const rootId = TreeNodeId.make("tc-draft-root");
    await act(async () => {
      setSnapshot({
        threadId,
        latestSeq: 1,
        compactions: [],
        nodes: [
          {
            id: rootId,
            threadId,
            parents: [],
            role: "user",
            text: "Original prompt",
            quote: null,
            sourceRunId: null,
            editedFromId: null,
            createdAt: "2026-12-09T01:00:00.000Z",
            seq: 1,
            reactions: [],
            doneOverride: null,
          },
        ],
      });
    });

    const card = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;
    await userEvent.click(card);
    await userEvent.click(
      card.querySelector<HTMLButtonElement>('[data-slot="tree-chat-reply-trigger"]')!,
    );
    const input = card.querySelector<HTMLTextAreaElement>(
      '[data-slot="tree-chat-composer-input"]',
    )!;
    await userEvent.type(input, "Important unsent reply");

    // Safari IME Enter (keyCode === 229) must NOT submit.
    await act(async () => {
      const imeEvent = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(imeEvent, "keyCode", { value: 229 });
      input.dispatchEvent(imeEvent);
    });
    expect(mockState.posted).toHaveLength(0);

    // Failed submit must preserve draft and keep composer open.
    mockState.postFailNext = true;
    await userEvent.click(
      card.querySelector<HTMLButtonElement>('[data-slot="tree-chat-composer-submit"]')!,
    );
    await vi.waitFor(() => expect(mockState.posted).toHaveLength(1));
    const inputAfterFailure = card.querySelector<HTMLTextAreaElement>(
      '[data-slot="tree-chat-composer-input"]',
    );
    expect(inputAfterFailure).not.toBeNull();
    expect(inputAfterFailure?.value).toBe("Important unsent reply");

    // Pan and zoom canvas, unmount TreeChatPanel, and remount -> camera and draft survive.
    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    await act(async () => {
      dragPanCanvas(panelEl, -60, -40, 21);
      panelEl.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          deltaY: -100,
          clientX: 300,
          clientY: 200,
        }),
      );
    });
    const savedCameraX = panelEl.getAttribute("data-camera-x");
    const savedCameraY = panelEl.getAttribute("data-camera-y");
    const savedCameraZoom = panelEl.getAttribute("data-camera-zoom");

    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "900px", height: "640px", display: "flex" }} />
      </RegistryContext.Provider>,
    );
    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "900px", height: "640px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const remountedPanel = screen.container.querySelector<HTMLElement>(
      '[data-slot="tree-chat-panel"]',
    )!;
    expect(remountedPanel.getAttribute("data-camera-x")).toBe(savedCameraX);
    expect(remountedPanel.getAttribute("data-camera-y")).toBe(savedCameraY);
    expect(remountedPanel.getAttribute("data-camera-zoom")).toBe(savedCameraZoom);
    const remountedInput = screen.container.querySelector<HTMLTextAreaElement>(
      '[data-slot="tree-chat-composer-input"]',
    );
    expect(remountedInput?.value).toBe("Important unsent reply");
  });

  it("contains wide tables, caps expanded card height, hides unfocused action bars, and renders left speaker avatars", async () => {
    using _scope = useTreeChatTestScope();
    const tableId = TreeNodeId.make("tc-table");
    const hugeId = TreeNodeId.make("tc-huge");
    const wideTable = [
      "| ColumnAlpha | ColumnBravo | ColumnCharlie | ColumnDelta | ColumnEcho | ColumnFoxtrot |",
      "| --- | --- | --- | --- | --- | --- |",
      "| Value123456 | Value234567 | Value345678 | Value456789 | Value567890 | Value678901 |",
    ].join("\n");
    const hugeText = Array.from(
      { length: 80 },
      (_, index) => `Paragraph ${index + 1}: Long detailed explanation block for stress testing.`,
    ).join("\n\n");

    setSnapshot({
      threadId,
      latestSeq: 2,
      compactions: [],
      nodes: [
        {
          id: tableId,
          threadId,
          parents: [],
          role: "user",
          text: wideTable,
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: hugeId,
          threadId,
          parents: [tableId],
          role: "assistant",
          text: hugeText,
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:05.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "900px", height: "640px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const tableCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${tableId}"]`)!;
    const hugeCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${hugeId}"]`)!;

    // Floated circular speaker avatar sits top-left inside the card body and clears leading tables.
    const avatar = tableCard.querySelector<HTMLElement>('[data-slot="tree-chat-card-avatar"]');
    const body = tableCard.querySelector<HTMLElement>('[data-slot="tree-chat-card-body"]')!;
    expect(avatar).not.toBeNull();
    expect(body.contains(avatar)).toBe(true);
    expect(avatar!.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      body.getBoundingClientRect().left - 1,
    );

    // Unfocused cards do not render hidden action bar buttons.
    expect(tableCard.querySelector('[data-slot="tree-chat-reply-trigger"]')).toBeNull();

    // Wide table must stay within the card's right boundary and clear the floated avatar.
    const tableContainer = tableCard.querySelector<HTMLElement>(".chat-markdown-table-container");
    expect(tableContainer).not.toBeNull();
    expect(avatar!.getBoundingClientRect().right).toBeLessThanOrEqual(
      tableContainer!.getBoundingClientRect().left + 1,
    );
    expect(tableContainer!.getBoundingClientRect().right).toBeLessThanOrEqual(
      tableCard.getBoundingClientRect().right + 1,
    );

    // Expanding a huge card reveals its full natural height without capping or inner scroll cues,
    // and shows an icon-only action bar with no visible text labels.
    await userEvent.click(hugeCard);
    const hugeBody = hugeCard.querySelector<HTMLElement>('[data-slot="tree-chat-card-body"]')!;
    expect(hugeBody.getBoundingClientRect().height).toBeGreaterThan(962);
    expect(hugeCard.querySelector('[data-slot="tree-chat-card-scroll-cue"]')).toBeNull();
    expect(window.getComputedStyle(hugeBody).touchAction).toBe("none");
    const actionButtons = [
      ...hugeCard.querySelectorAll<HTMLButtonElement>(
        '[data-slot="tree-chat-card-actions"] button',
      ),
    ];
    expect(actionButtons.length).toBeGreaterThanOrEqual(3);
    for (const button of actionButtons) {
      expect(button.textContent?.trim()).toBe("");
    }
  });

  it("re-centers after width-0 mount, prevents focus scroll, supports touch pan on cards, and has recenter button", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-zero-root");
    setSnapshot({
      threadId,
      latestSeq: 1,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "assistant",
          text: "Card mounted while hidden at zero width",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div data-testid="shell" style={{ width: "0px", height: "640px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    expect(panelEl.getAttribute("data-camera-x")).toBe("0");

    // Expand container from 0px to 800px -> ResizeObserver centers the tree.
    const shell = screen.container.querySelector<HTMLElement>('[data-testid="shell"]')!;
    shell.style.width = "800px";
    await vi.waitFor(() => {
      expect(Number(panelEl.getAttribute("data-camera-x"))).not.toBe(0);
    });
    const centeredX = panelEl.getAttribute("data-camera-x");

    // Touch pan starting on a card must move camera without throwing.
    const card = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;
    await act(async () => {
      card.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 7,
          pointerType: "touch",
          button: 0,
          clientX: 300,
          clientY: 120,
        }),
      );
      panelEl.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 7,
          pointerType: "touch",
          clientX: 420,
          clientY: 180,
        }),
      );
      panelEl.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 7,
          pointerType: "touch",
          clientX: 420,
          clientY: 180,
        }),
      );
    });
    expect(panelEl.getAttribute("data-camera-x")).not.toBe(centeredX);

    // Recenter button brings camera back to centeredX and exposes consistent labels.
    const recenterButton = screen.container.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-recenter-trigger"]',
    );
    expect(recenterButton).not.toBeNull();
    expect(recenterButton?.getAttribute("aria-label")).toBe("Recenter tree");
    expect(recenterButton?.getAttribute("title")).toBe("Recenter tree");
    await userEvent.click(recenterButton!);
    await vi.waitFor(() => {
      expect(panelEl.getAttribute("data-camera-x")).toBe(centeredX);
    });

    // Focusing an inline composer never scrolls the viewport container.
    await userEvent.click(card);
    await userEvent.click(
      card.querySelector<HTMLButtonElement>('[data-slot="tree-chat-reply-trigger"]')!,
    );
    expect(panelEl.scrollTop).toBe(0);
    expect(panelEl.scrollLeft).toBe(0);
  });

  it("seeds tab unread dot on unvisited thread and keeps per-card unread dot visible on avatar until focused", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-unread-root");
    const replyId = TreeNodeId.make("tc-unread-reply");
    setSnapshot({
      threadId,
      latestSeq: 1,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "user",
          text: "First question",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    // Mount ONLY TreeChatTabIcon (TreeChatPanel unmounted, simulating an unvisited thread).
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div className="relative inline-flex" data-testid="tab-icon">
          <TreeChatTabIcon threadRef={threadRef} />
        </div>
      </RegistryContext.Provider>,
    );
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).toBeNull();

    // New assistant card arrives while TreeChatPanel is still unmounted -> tab dot MUST appear.
    await act(async () => {
      setSnapshot({
        threadId,
        latestSeq: 2,
        compactions: [],
        nodes: [
          ...mockState.snapshot!.nodes,
          {
            id: replyId,
            threadId,
            parents: [rootId],
            role: "assistant",
            text: "这是一条新的中文回复，用于测试未读红点不遮挡文字。",
            quote: null,
            sourceRunId: null,
            editedFromId: null,
            createdAt: "2026-12-09T01:00:05.000Z",
            seq: 2,
            reactions: [],
            doneOverride: null,
          },
        ],
      });
    });

    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).not.toBeNull();
    });

    // Now open TreeChatPanel -> tab dot clears, per-card dot stays visible on the avatar corner until focused.
    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "800px", height: "500px", display: "flex", flexDirection: "column" }}>
          <div className="relative inline-flex" data-testid="tab-icon">
            <TreeChatTabIcon threadRef={threadRef} />
          </div>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const replyCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${replyId}"]`)!;
    const cardDot = replyCard.querySelector<HTMLElement>('[data-slot="tree-chat-card-unread"]');
    const cardAvatar = replyCard.querySelector<HTMLElement>('[data-slot="tree-chat-card-avatar"]');
    expect(cardDot).not.toBeNull();
    expect(cardAvatar?.contains(cardDot)).toBe(true);

    // Focusing the unread card clears its per-card dot.
    await userEvent.click(replyCard);
    expect(replyCard.querySelector('[data-slot="tree-chat-card-unread"]')).toBeNull();
  });

  it("only flags off-screen unread dot when visible with non-zero size and clears only when panned into view", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-off-root");
    const c1Id = TreeNodeId.make("tc-off-c1");
    const c2Id = TreeNodeId.make("tc-off-c2");
    const c3Id = TreeNodeId.make("tc-off-c3");
    const farReplyId = TreeNodeId.make("tc-off-far-reply");

    setSnapshot({
      threadId,
      latestSeq: 4,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "user",
          text: "Root question",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: c1Id,
          threadId,
          parents: [rootId],
          role: "user",
          text: "Branch 1",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:01.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
        {
          id: c2Id,
          threadId,
          parents: [rootId],
          role: "user",
          text: "Branch 2",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:02.000Z",
          seq: 3,
          reactions: [],
          doneOverride: null,
        },
        {
          id: c3Id,
          threadId,
          parents: [rootId],
          role: "user",
          text: "Branch 3 far right",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:03.000Z",
          seq: 4,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    // First verify 0x0 hidden mount never fires a false-positive offscreen dot.
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div data-testid="shell" style={{ width: "0px", height: "0px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const hiddenReplyId = TreeNodeId.make("tc-off-hidden-reply");
    await act(async () => {
      setSnapshot({
        threadId,
        latestSeq: 5,
        compactions: [],
        nodes: [
          ...mockState.snapshot!.nodes,
          {
            id: hiddenReplyId,
            threadId,
            parents: [c1Id],
            role: "assistant",
            text: "Arrived while collapsed at 0x0",
            quote: null,
            sourceRunId: null,
            editedFromId: null,
            createdAt: "2026-12-09T01:00:04.000Z",
            seq: 5,
            reactions: [],
            doneOverride: null,
          },
        ],
      });
    });
    expect(screen.container.querySelector('[data-slot="tree-chat-offscreen-unread"]')).toBeNull();

    // Expand viewport to narrow 400x400 so Branch 3's child will arrive off-screen to the right.
    const shell = screen.container.querySelector<HTMLElement>('[data-testid="shell"]')!;
    shell.style.width = "400px";
    shell.style.height = "400px";
    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    await vi.waitFor(() => {
      expect(Number(panelEl.getAttribute("data-camera-x"))).not.toBe(0);
    });

    // Pan far left so Branch 3 is guaranteed off-screen to the right.
    await act(async () => {
      dragPanCanvas(panelEl, 600, 0, 31);
    });

    // Assistant reply arrives under Branch 3 (off-screen) -> offscreen dot appears.
    await act(async () => {
      setSnapshot({
        threadId,
        latestSeq: 6,
        compactions: [],
        nodes: [
          ...mockState.snapshot!.nodes,
          {
            id: farReplyId,
            threadId,
            parents: [c3Id],
            role: "assistant",
            text: "Far right off-screen assistant reply",
            quote: null,
            sourceRunId: null,
            editedFromId: null,
            createdAt: "2026-12-09T01:00:05.000Z",
            seq: 6,
            reactions: [],
            doneOverride: null,
          },
        ],
      });
    });

    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-slot="tree-chat-offscreen-unread"]'),
      ).not.toBeNull();
    });

    // Pan the WRONG way (further left, away from farReplyId) -> offscreen dot MUST stay on.
    await act(async () => {
      dragPanCanvas(panelEl, 200, 0, 32);
    });
    expect(
      screen.container.querySelector('[data-slot="tree-chat-offscreen-unread"]'),
    ).not.toBeNull();

    // Pan RIGHT until farReplyId enters the visible viewport -> offscreen dot clears.
    await act(async () => {
      dragPanCanvas(panelEl, -1200, -180, 33);
    });
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-slot="tree-chat-offscreen-unread"]')).toBeNull();
    });
  });

  it("centers on the most recently active component, fits all, keeps inline composer layout-stable, and suppresses quote toolbar below 0.6 zoom", async () => {
    using _scope = useTreeChatTestScope();
    const oldRootId = TreeNodeId.make("tc-old-root");
    const dagRootId = TreeNodeId.make("tc-dag-root");
    const dagLeftId = TreeNodeId.make("tc-dag-left");
    const dagRightId = TreeNodeId.make("tc-dag-right");
    const dagMergeId = TreeNodeId.make("tc-dag-merge");

    setSnapshot({
      threadId,
      latestSeq: 5,
      compactions: [],
      nodes: [
        {
          id: oldRootId,
          threadId,
          parents: [],
          role: "user",
          text: "Old initial test message",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: dagRootId,
          threadId,
          parents: [],
          role: "assistant",
          text: "Latest theorem overview card with selectable content.",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:01:00.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
        {
          id: dagLeftId,
          threadId,
          parents: [dagRootId],
          role: "assistant",
          text: "Left proof branch",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:01:10.000Z",
          seq: 3,
          reactions: [],
          doneOverride: null,
        },
        {
          id: dagRightId,
          threadId,
          parents: [dagRootId],
          role: "assistant",
          text: "Right proof branch",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:01:20.000Z",
          seq: 4,
          reactions: [],
          doneOverride: null,
        },
        {
          id: dagMergeId,
          threadId,
          parents: [dagLeftId, dagRightId],
          role: "assistant",
          text: "Merged conclusion",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:01:30.000Z",
          seq: 5,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "540px", height: "720px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    const dagRootCard = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${dagRootId}"]`,
    )!;
    const dagLeftCard = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${dagLeftId}"]`,
    )!;
    const oldRootCard = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${oldRootId}"]`,
    )!;
    const panelRect = panelEl.getBoundingClientRect();

    // Initial camera centers on latest active component root (dagRoot), NOT oldest seq=1 root.
    const dagRootRect = dagRootCard.getBoundingClientRect();
    expect(dagRootRect.left).toBeGreaterThanOrEqual(panelRect.left);
    expect(dagRootRect.right).toBeLessThanOrEqual(panelRect.right);

    // Opening inline Reply composer below dagRoot does NOT push dagLeft downward.
    await userEvent.click(dagRootCard);
    const leftTopBeforeComposer = dagLeftCard.offsetTop;
    await userEvent.click(
      dagRootCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-reply-trigger"]')!,
    );
    expect(dagRootCard.querySelector('[data-slot="tree-chat-inline-composer"]')).not.toBeNull();
    expect(dagLeftCard.offsetTop).toBe(leftTopBeforeComposer);

    // New topic composer closes on empty-canvas click-outside.
    await userEvent.click(
      screen.container.querySelector<HTMLButtonElement>(
        '[data-slot="tree-chat-new-root-trigger"]',
      )!,
    );
    expect(screen.container.querySelector('[data-slot="tree-chat-root-composer"]')).not.toBeNull();
    await act(async () => {
      panelEl.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 41,
          pointerType: "mouse",
          clientX: panelRect.left + 12,
          clientY: panelRect.top + 12,
        }),
      );
      panelEl.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 0,
          pointerId: 41,
          pointerType: "mouse",
          clientX: panelRect.left + 12,
          clientY: panelRect.top + 12,
        }),
      );
    });
    expect(screen.container.querySelector('[data-slot="tree-chat-root-composer"]')).toBeNull();

    // Middle-mouse drag starting over a card pans the canvas.
    const cameraXBeforeMiddle = Number(panelEl.getAttribute("data-camera-x"));
    await act(async () => {
      dagRootCard.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 1,
          pointerId: 42,
          pointerType: "mouse",
          clientX: 200,
          clientY: 120,
        }),
      );
      panelEl.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          button: 1,
          pointerId: 42,
          pointerType: "mouse",
          clientX: 280,
          clientY: 120,
        }),
      );
      panelEl.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 1,
          pointerId: 42,
          pointerType: "mouse",
          clientX: 280,
          clientY: 120,
        }),
      );
    });
    expect(Number(panelEl.getAttribute("data-camera-x"))).toBe(cameraXBeforeMiddle + 80);

    const dagMergeCard = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${dagMergeId}"]`,
    )!;

    // Fit all frames BOTH oldRoot and dagMerge inside the viewport, and suppresses quote toolbar at low zoom.
    await userEvent.click(
      screen.container.querySelector<HTMLButtonElement>('[data-slot="tree-chat-fit-all-trigger"]')!,
    );
    await vi.waitFor(() => {
      const livePanelRect = panelEl.getBoundingClientRect();
      expect(Number(panelEl.getAttribute("data-camera-zoom"))).toBeLessThan(0.6);
      expect(oldRootCard.getBoundingClientRect().left).toBeGreaterThanOrEqual(
        livePanelRect.left + 16,
      );
      expect(dagMergeCard.getBoundingClientRect().right).toBeLessThanOrEqual(
        livePanelRect.right - 16,
      );
    });

    // Selecting text while zoom < 0.6 must NOT show the quote toolbar.
    const paragraphEl = dagRootCard.querySelector("p")!;
    const textNode = paragraphEl.firstChild!;
    await act(async () => {
      const range = document.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 12);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      dagRootCard.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    expect(document.querySelector('[data-slot="tree-chat-quote-action"]')).toBeNull();
  });

  it("closes composers on Escape without leaving Reply focused or workspace keyboard outline on the panel, and expands medium cards fully on small phones", async () => {
    using _scope = useTreeChatTestScope();
    const controller = createWorkspaceFocusController(document);
    try {
      const rootId = TreeNodeId.make("tc-escape-root");
      const mediumText = Array.from(
        { length: 14 },
        (_, index) =>
          `Step ${index + 1}: Probability contribution remains 1/8 after summing over valid branches.`,
      ).join("\n\n");
      setSnapshot({
        threadId,
        latestSeq: 1,
        compactions: [],
        nodes: [
          {
            id: rootId,
            threadId,
            parents: [],
            role: "assistant",
            text: mediumText,
            quote: null,
            sourceRunId: null,
            editedFromId: null,
            createdAt: "2026-12-09T01:00:00.000Z",
            seq: 1,
            reactions: [],
            doneOverride: null,
          },
        ],
      });

      await using screen = await render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <div
            data-workspace-area="panel"
            data-workspace-order={2}
            tabIndex={-1}
            style={{ width: "361px", height: "662px", display: "flex" }}
          >
            <div data-right-panel-surface-content="" style={{ display: "flex", flex: 1 }}>
              <TreeChatPanel threadRef={threadRef} visible={true} />
            </div>
          </div>
        </RegistryContext.Provider>,
      );

      const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
      const cardEl = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;

      // Small phone (361x662): medium-tall card expands completely (> 70% of 662px) with no scroll cap.
      await userEvent.click(cardEl);
      const bodyEl = cardEl.querySelector<HTMLElement>('[data-slot="tree-chat-card-body"]')!;
      expect(bodyEl.getBoundingClientRect().height).toBeGreaterThan(465);
      expect(bodyEl.scrollHeight).toBeLessThanOrEqual(bodyEl.clientHeight + 2);
      expect(cardEl.querySelector('[data-slot="tree-chat-card-scroll-cue"]')).toBeNull();

      // Pan canvas up so the bottom Reply button of the full-height card is inside the 361x662 phone viewport.
      const replyTrigger = cardEl.querySelector<HTMLButtonElement>(
        '[data-slot="tree-chat-reply-trigger"]',
      )!;
      const panelRect = panelEl.getBoundingClientRect();
      const replyRect = replyTrigger.getBoundingClientRect();
      if (replyRect.bottom > panelRect.bottom - 72) {
        const panUp = Math.ceil(replyRect.bottom - (panelRect.bottom - 96));
        await act(async () => {
          dragPanCanvas(panelEl, 0, -panUp, 61);
        });
      }

      // Open inline composer, press Escape -> neither Reply nor panel keyboard-focus outline activates.
      await userEvent.click(replyTrigger);
      const composerInput = cardEl.querySelector<HTMLTextAreaElement>(
        '[data-slot="tree-chat-composer-input"]',
      )!;
      expect(document.activeElement).toBe(composerInput);

      const focusSink = panelEl.querySelector<HTMLElement>('[data-slot="tree-chat-focus-sink"]')!;
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(cardEl.querySelector('[data-slot="tree-chat-inline-composer"]')).toBeNull();
      });

      expect(document.activeElement).toBe(focusSink);
      expect(document.activeElement).not.toBe(replyTrigger);
      expect(panelEl.hasAttribute("data-workspace-keyboard-focus")).toBe(false);
      expect(window.getComputedStyle(panelEl).outlineStyle).toBe("none");

      // Open root composer, press Escape -> no workspace keyboard outline on panel.
      await userEvent.click(
        screen.container.querySelector<HTMLButtonElement>(
          '[data-slot="tree-chat-new-root-trigger"]',
        )!,
      );
      const rootInput = screen.container.querySelector<HTMLTextAreaElement>(
        '[data-slot="tree-chat-root-input"]',
      )!;
      expect(document.activeElement).toBe(rootInput);

      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => {
        expect(screen.container.querySelector('[data-slot="tree-chat-root-composer"]')).toBeNull();
      });

      expect(document.activeElement).toBe(focusSink);
      expect(document.activeElement).not.toBe(replyTrigger);
      expect(panelEl.hasAttribute("data-workspace-keyboard-focus")).toBe(false);
      expect(window.getComputedStyle(panelEl).outlineStyle).toBe("none");
    } finally {
      controller.dispose();
    }
  });

  it("claims Space from type-to-focus, suppresses Linux middle-mouse paste events, and keeps touch-none on non-scrollable focused cards", async () => {
    using _scope = useTreeChatTestScope();
    const shortId = TreeNodeId.make("tc-gesture-short");
    const longId = TreeNodeId.make("tc-gesture-long");
    const longBody = Array.from(
      { length: 40 },
      (_, index) => `Long line ${index + 1}: overflow text for expanded body scrolling.`,
    ).join("\n\n");
    setSnapshot({
      threadId,
      latestSeq: 2,
      compactions: [],
      nodes: [
        {
          id: shortId,
          threadId,
          parents: [],
          role: "assistant",
          text: "Short card body that fits comfortably without scrolling.",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: longId,
          threadId,
          parents: [shortId],
          role: "assistant",
          text: longBody,
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:05.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "600px", height: "720px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    const shortCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${shortId}"]`)!;
    const longCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${longId}"]`)!;
    const shortBody = shortCard.querySelector<HTMLElement>('[data-slot="tree-chat-card-body"]')!;

    // Space is claimed by the panel so global type-to-focus does not steal it into the main composer.
    expect(panelEl.getAttribute("aria-keyshortcuts")).toContain("Space");
    let redirectedToComposer: boolean | null = null;
    const captureProbe = (event: KeyboardEvent) => {
      redirectedToComposer = shouldTypeToFocusComposer(event);
    };
    window.addEventListener("keydown", captureProbe, true);
    try {
      panelEl.focus();
      const spaceDown = new KeyboardEvent("keydown", {
        key: " ",
        code: "Space",
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        panelEl.dispatchEvent(spaceDown);
      });
      expect(redirectedToComposer).toBe(false);
      expect(spaceDown.defaultPrevented).toBe(true);

      // Space + left-drag starting on a card pans the canvas without focusing the card.
      const camBeforeSpace = {
        x: Number(panelEl.getAttribute("data-camera-x")),
        y: Number(panelEl.getAttribute("data-camera-y")),
      };
      const shortRect = shortCard.getBoundingClientRect();
      const sx = Math.round(shortRect.left + 40);
      const sy = Math.round(shortRect.top + 24);
      await act(async () => {
        shortBody.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerId: 31,
            pointerType: "mouse",
            clientX: sx,
            clientY: sy,
          }),
        );
        panelEl.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            button: 0,
            pointerId: 31,
            pointerType: "mouse",
            clientX: sx + 50,
            clientY: sy - 40,
          }),
        );
        panelEl.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            button: 0,
            pointerId: 31,
            pointerType: "mouse",
            clientX: sx + 50,
            clientY: sy - 40,
          }),
        );
        shortBody.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        window.dispatchEvent(
          new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true }),
        );
      });
      expect(Number(panelEl.getAttribute("data-camera-x"))).toBe(camBeforeSpace.x + 50);
      expect(Number(panelEl.getAttribute("data-camera-y"))).toBe(camBeforeSpace.y - 40);
      expect(shortCard.getAttribute("data-focused")).toBe("false");
    } finally {
      window.removeEventListener("keydown", captureProbe, true);
    }

    // Middle-mouse pan keeps pointerdown unprevented (so Chromium fires mouseup) and prevents
    // mousedown/mouseup/auxclick (which cancels Linux primary-selection paste) without focusing cards.
    const midPointerDown = new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      button: 1,
      pointerId: 32,
      pointerType: "mouse",
      clientX: 120,
      clientY: 120,
    });
    const midMouseDown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      button: 1,
    });
    const midMouseUp = new MouseEvent("mouseup", {
      bubbles: true,
      cancelable: true,
      button: 1,
    });
    const midAuxClick = new MouseEvent("auxclick", {
      bubbles: true,
      cancelable: true,
      button: 1,
    });
    await act(async () => {
      shortBody.dispatchEvent(midPointerDown);
      shortBody.dispatchEvent(midMouseDown);
      panelEl.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 1,
          pointerId: 32,
          pointerType: "mouse",
          clientX: 120,
          clientY: 120,
        }),
      );
      document.body.dispatchEvent(midMouseUp);
      shortBody.dispatchEvent(midAuxClick);
    });
    expect(midPointerDown.defaultPrevented).toBe(false);
    expect(midMouseDown.defaultPrevented).toBe(true);
    expect(midMouseUp.defaultPrevented).toBe(true);
    expect(midAuxClick.defaultPrevented).toBe(true);
    expect(shortCard.getAttribute("data-focused")).toBe("false");

    // Focused non-scrollable card body keeps touch-action: none and is not an overflow-y scroll
    // container (preventing mobile Chromium pointercancel during vertical canvas drags).
    await userEvent.click(shortCard);
    expect(shortCard.getAttribute("data-focused")).toBe("true");
    const shortBodyStyle = window.getComputedStyle(shortBody);
    expect(shortBodyStyle.overflowY).not.toBe("auto");
    expect(shortBodyStyle.touchAction).toBe("none");

    // Focusing a long card expands it completely while keeping touch-action: none.
    await userEvent.click(longCard);
    const longBodyEl = longCard.querySelector<HTMLElement>('[data-slot="tree-chat-card-body"]')!;
    const longBodyStyle = window.getComputedStyle(longBodyEl);
    expect(longBodyEl.getBoundingClientRect().height).toBeGreaterThan(962);
    expect(longBodyStyle.touchAction).toBe("none");
  });

  it("supports emoji reactions, zoom controls with 100% reset, hide-resolved dimming, and node.updated stream merging", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-rx-root");
    const repliedId = TreeNodeId.make("tc-rx-replied");
    const reactedOnlyId = TreeNodeId.make("tc-rx-reacted");
    const openLeafId = TreeNodeId.make("tc-rx-open");

    const baseSnapshot: TreeChatSnapshot = {
      threadId,
      latestSeq: 4,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "user",
          text: "Root question with child reply",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: repliedId,
          threadId,
          parents: [rootId],
          role: "assistant",
          text: "Assistant reply that gets a follow-up",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:05.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
        {
          id: openLeafId,
          threadId,
          parents: [repliedId],
          role: "user",
          text: "Open unresolved user follow-up",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:10.000Z",
          seq: 3,
          reactions: [],
          doneOverride: null,
        },
        {
          id: reactedOnlyId,
          threadId,
          parents: [rootId],
          role: "user",
          text: "Acknowledged by assistant reaction only",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:15.000Z",
          seq: 4,
          reactions: [
            {
              actor: "assistant",
              emoji: "👍",
              createdAt: "2026-12-09T01:00:20.000Z",
            },
          ],
          doneOverride: null,
        },
      ],
    };

    // Verify applyTreeChatStreamEvent handles node.updated in place.
    const mergedSnapshot = applyTreeChatStreamEvent(baseSnapshot, {
      type: "node.updated",
      threadId,
      latestSeq: 4,
      node: {
        ...baseSnapshot.nodes[0]!,
        text: "Updated via stream",
      },
    });
    expect(mergedSnapshot?.nodes).toHaveLength(4);
    expect(mergedSnapshot?.nodes[0]?.text).toBe("Updated via stream");

    setSnapshot(baseSnapshot);

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "900px", height: "640px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    const stageEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-stage"]')!;
    const rootCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;
    const repliedCard = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${repliedId}"]`,
    )!;
    const reactedOnlyCard = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${reactedOnlyId}"]`,
    )!;
    const openLeafCard = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${openLeafId}"]`,
    )!;

    // Assistant reaction pill is visible immediately without focusing the card.
    const initialPill = reactedOnlyCard.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-reaction-pill"][data-emoji="👍"]',
    )!;
    expect(initialPill).not.toBeNull();
    expect(initialPill.getAttribute("aria-pressed")).toBe("false");
    expect(initialPill.textContent).toBe("👍");

    // Clicking existing pill adds user reaction -> count becomes 2 and aria-pressed becomes true.
    await userEvent.click(initialPill);
    expect(mockState.reactions).toHaveLength(1);
    expect(mockState.reactions[0]).toMatchObject({
      nodeId: reactedOnlyId,
      emoji: "👍",
      active: true,
    });
    const combinedPill = reactedOnlyCard.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-reaction-pill"][data-emoji="👍"]',
    )!;
    expect(combinedPill.getAttribute("aria-pressed")).toBe("true");
    expect(combinedPill.textContent).toBe("👍2");
    expect(combinedPill.getAttribute("aria-label")).toBe("You and Assistant reacted with 👍");

    // Clicking again removes user reaction -> back to assistant-only pill.
    await userEvent.click(combinedPill);
    expect(mockState.reactions[1]).toMatchObject({
      nodeId: reactedOnlyId,
      emoji: "👍",
      active: false,
    });
    expect(
      reactedOnlyCard.querySelector('[data-slot="tree-chat-reaction-pill"][data-emoji="👍"]')
        ?.textContent,
    ).toBe("👍");

    // Focus open leaf and open SmilePlus reaction picker popover.
    await userEvent.click(openLeafCard);
    const reactTrigger = openLeafCard.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-react-trigger"]',
    )!;
    await userEvent.click(reactTrigger);
    const heartOption = await vi.waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(
        '[data-slot="tree-chat-reaction-option"][data-emoji="❤️"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    await userEvent.click(heartOption);
    expect(
      openLeafCard.querySelector('[data-slot="tree-chat-reaction-pill"][data-emoji="❤️"]'),
    ).not.toBeNull();

    // Remove the ❤️ reaction on openLeaf so it returns to unresolved before testing Hide Resolved.
    await userEvent.click(
      openLeafCard.querySelector<HTMLButtonElement>(
        '[data-slot="tree-chat-reaction-pill"][data-emoji="❤️"]',
      )!,
    );
    expect(
      openLeafCard.querySelector('[data-slot="tree-chat-reaction-pill"][data-emoji="❤️"]'),
    ).toBeNull();

    // Unfocus openLeaf by double-clicking empty canvas.
    for (const pointerId of [50, 51]) {
      await act(async () => {
        panelEl.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerId,
            clientX: 16,
            clientY: 16,
          }),
        );
        panelEl.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            button: 0,
            pointerId,
            clientX: 16,
            clientY: 16,
          }),
        );
      });
    }

    // Toggle Hide Resolved -> dims replied cards and reacted cards, keeps open leaf bright.
    const hideResolvedBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-hide-resolved-trigger"]',
    )!;
    expect(hideResolvedBtn.getAttribute("aria-pressed")).toBe("false");
    await userEvent.click(hideResolvedBtn);
    expect(hideResolvedBtn.getAttribute("aria-pressed")).toBe("true");
    expect(rootCard.getAttribute("data-dimmed")).toBe("true");
    expect(repliedCard.getAttribute("data-dimmed")).toBe("true");
    expect(reactedOnlyCard.getAttribute("data-dimmed")).toBe("true");
    expect(openLeafCard.getAttribute("data-dimmed")).toBe("false");

    // Edges targeting resolved cards are dimmed while edge to openLeaf stays clear.
    const dimmedEdges = screen.container.querySelectorAll(
      '[data-slot="tree-chat-edge"][data-dimmed="true"]',
    );
    const clearEdges = screen.container.querySelectorAll(
      '[data-slot="tree-chat-edge"][data-dimmed="false"]',
    );
    expect(dimmedEdges.length).toBe(2);
    expect(clearEdges.length).toBe(1);

    // Focusing a resolved card restores legibility (data-dimmed becomes false).
    await userEvent.click(repliedCard);
    expect(repliedCard.getAttribute("data-dimmed")).toBe("false");

    // Zoom toolbar: Zoom In, Zoom Out, 100% reset with smooth animation and boundary disabling.
    const zoomOutBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-zoom-out-trigger"]',
    )!;
    const zoomResetBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-zoom-reset-trigger"]',
    )!;
    const zoomInBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-zoom-in-trigger"]',
    )!;

    expect(zoomResetBtn.textContent).toBe("100%");
    await userEvent.click(zoomInBtn);
    expect(stageEl.getAttribute("data-animate-pan")).toBe("true");
    expect(stageEl.style.willChange).toBe("");
    expect(window.getComputedStyle(stageEl).willChange).toBe("auto");
    expect(stageEl.style.transform).toMatch(/^translate\([^)]+\) scale\(/);
    expect(Number(panelEl.getAttribute("data-camera-zoom"))).toBeGreaterThan(1);
    expect(zoomResetBtn.textContent).toBe("115%");

    await userEvent.click(zoomResetBtn);
    expect(panelEl.getAttribute("data-camera-zoom")).toBe("1.00");
    expect(zoomResetBtn.textContent).toBe("100%");
    expect(stageEl.style.willChange).toBe("");
    expect(stageEl.style.transform).toMatch(/^translate\(/);
    expect(stageEl.style.transform).not.toContain("scale(");

    // Interrupting an active wheel gesture (even at ~100% zoom) with 100% reset still de-composites cleanly.
    await act(async () => {
      panelEl.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          deltaX: 24,
          deltaY: 0,
          clientX: 300,
          clientY: 200,
        }),
      );
    });
    expect(stageEl.style.willChange).toBe("transform");
    await userEvent.click(zoomResetBtn);
    expect(stageEl.style.willChange).toBe("");
    expect(stageEl.style.transform).toMatch(/^translate\(/);
    expect(stageEl.style.transform).not.toContain("translate3d");

    await userEvent.click(zoomOutBtn);
    expect(Number(panelEl.getAttribute("data-camera-zoom"))).toBeLessThan(1);
    expect(zoomResetBtn.textContent).toBe("80%");

    // Step to minZoom (5%) -> Zoom Out becomes disabled and switches to zoomed-out overview canvas.
    for (let step = 0; step < 16 && !zoomOutBtn.disabled; step += 1) {
      await userEvent.click(zoomOutBtn);
    }
    expect(zoomOutBtn.disabled).toBe(true);
    expect(zoomResetBtn.textContent).toBe("5%");
    expect(panelEl.getAttribute("data-zoom-mode")).toBe("overview");

    // Step to MAX_ZOOM -> Zoom In becomes disabled and returns to readable mode.
    for (let step = 0; step < 20 && !zoomInBtn.disabled; step += 1) {
      await userEvent.click(zoomInBtn);
    }
    expect(zoomInBtn.disabled).toBe(true);
    expect(zoomResetBtn.textContent).toBe("185%");
    expect(panelEl.getAttribute("data-zoom-mode")).toBe("read");

    // Switching threads mid-wheel clears compositing so the next thread starts crisp in 2D.
    await act(async () => {
      panelEl.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          deltaY: 80,
          clientX: 300,
          clientY: 200,
        }),
      );
    });
    expect(stageEl.style.willChange).toBe("transform");
    const otherThreadRef = scopeThreadRef(environmentId, ThreadId.make("thread-tree-browser-next"));
    await screen.rerender(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "900px", height: "640px", display: "flex" }}>
          <TreeChatPanel threadRef={otherThreadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );
    const nextStageEl = screen.container.querySelector<HTMLElement>(
      '[data-slot="tree-chat-stage"]',
    )!;
    expect(nextStageEl.style.willChange).toBe("");
    expect(window.getComputedStyle(nextStageEl).willChange).toBe("auto");
    expect(nextStageEl.style.transform).toMatch(/^translate\(/);
    expect(nextStageEl.style.transform).not.toContain("translate3d");
  });

  it("applies atomic nodes.deleted stream events and keeps focus, unseen dots, and empty state consistent on delete/rewire", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-del-root");
    const midId = TreeNodeId.make("tc-del-mid");
    const childId = TreeNodeId.make("tc-del-child");
    const farUnseenId = TreeNodeId.make("tc-del-unseen");

    const initialSnapshot: TreeChatSnapshot = {
      threadId,
      latestSeq: 3,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "user",
          text: "Root topic",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: midId,
          threadId,
          parents: [rootId],
          role: "assistant",
          text: "Middle card to delete",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:05.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
        {
          id: childId,
          threadId,
          parents: [midId],
          role: "assistant",
          text: "Child card rewired to root",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:10.000Z",
          seq: 3,
          reactions: [],
          doneOverride: null,
        },
      ],
    };

    // Pure stream reducer atomically removes deleted card and updates rewired child in one step.
    const splicedSnapshot = applyTreeChatStreamEvent(initialSnapshot, {
      type: "nodes.deleted",
      threadId,
      deletedIds: [midId],
      updatedNodes: [{ ...initialSnapshot.nodes[2]!, parents: [rootId] }],
      latestSeq: 4,
    })!;
    expect(splicedSnapshot.nodes.map((node) => node.id)).toEqual([rootId, childId]);
    expect(splicedSnapshot.nodes[1]?.parents).toEqual([rootId]);
    expect(splicedSnapshot.latestSeq).toBe(4);

    setSnapshot(initialSnapshot);

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "640px", height: "420px", display: "flex", flexDirection: "column" }}>
          <div className="relative inline-flex" data-testid="tab-icon-delete">
            <TreeChatTabIcon threadRef={threadRef} />
          </div>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    const midCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${midId}"]`)!;

    // Focus midCard and open a reply composer on it.
    await userEvent.click(midCard);
    expect(midCard.getAttribute("data-focused")).toBe("true");
    await userEvent.click(
      midCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-reply-trigger"]')!,
    );
    expect(
      midCard.querySelector<HTMLTextAreaElement>('[data-slot="tree-chat-composer-input"]'),
    ).not.toBeNull();

    // Delete midCard and splice childId -> rootId live.
    await act(async () => {
      setSnapshot(splicedSnapshot);
    });
    expect(screen.container.querySelector(`[data-node-id="${midId}"]`)).toBeNull();
    expect(screen.container.querySelector(`[data-node-id="${rootId}"]`)).not.toBeNull();
    expect(screen.container.querySelector(`[data-node-id="${childId}"]`)).not.toBeNull();
    expect(screen.container.querySelector('[data-slot="tree-chat-inline-composer"]')).toBeNull();
    expect(screen.container.querySelectorAll('[data-slot="tree-chat-edge"]')).toHaveLength(1);

    // Pan far away so a newly added assistant card lands off-screen and shows the off-screen unread dot.
    await act(async () => {
      dragPanCanvas(panelEl, 2400, 1800, 91);
    });
    const withOffscreenUnseen: TreeChatSnapshot = {
      ...splicedSnapshot,
      latestSeq: 5,
      nodes: [
        ...splicedSnapshot.nodes,
        {
          id: farUnseenId,
          threadId,
          parents: [childId],
          role: "assistant",
          text: "Off-screen assistant card",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:20.000Z",
          seq: 5,
          reactions: [],
          doneOverride: null,
        },
      ],
    };
    await act(async () => {
      setSnapshot(withOffscreenUnseen);
    });
    expect(
      screen.container.querySelector('[data-slot="tree-chat-offscreen-unread"]'),
    ).not.toBeNull();

    // Deleting the off-screen unseen card immediately clears the off-screen unread dot.
    const afterDeletingUnseen = applyTreeChatStreamEvent(withOffscreenUnseen, {
      type: "nodes.deleted",
      threadId,
      deletedIds: [farUnseenId],
      updatedNodes: [],
      latestSeq: 6,
    })!;
    await act(async () => {
      setSnapshot(afterDeletingUnseen);
    });
    expect(screen.container.querySelector('[data-slot="tree-chat-offscreen-unread"]')).toBeNull();

    // Deleting all remaining cards transitions cleanly to the empty state.
    const emptySnapshot = applyTreeChatStreamEvent(afterDeletingUnseen, {
      type: "nodes.deleted",
      threadId,
      deletedIds: [rootId, childId],
      updatedNodes: [],
      latestSeq: 7,
    })!;
    await act(async () => {
      setSnapshot(emptySnapshot);
    });
    expect(screen.container.querySelector('[data-slot="tree-chat-empty"]')).not.toBeNull();
    expect(screen.container.querySelectorAll('[data-slot="tree-chat-card"]')).toHaveLength(0);

    // Adding a fresh card after emptying re-centers the camera instead of keeping the far-panned offset.
    const freshRootId = TreeNodeId.make("tc-del-fresh");
    await act(async () => {
      setSnapshot({
        ...emptySnapshot,
        latestSeq: 8,
        nodes: [
          {
            id: freshRootId,
            threadId,
            parents: [],
            role: "assistant",
            text: "Fresh root after clearing canvas",
            quote: null,
            sourceRunId: null,
            editedFromId: null,
            createdAt: "2026-12-09T01:00:30.000Z",
            seq: 8,
            reactions: [],
            doneOverride: null,
          },
        ],
      });
    });
    const freshCard = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${freshRootId}"]`,
    )!;
    expect(freshCard).not.toBeNull();
    const panelRect = panelEl.getBoundingClientRect();
    const freshRect = freshCard.getBoundingClientRect();
    expect(freshRect.left).toBeGreaterThanOrEqual(panelRect.left - 8);
    expect(freshRect.right).toBeLessThanOrEqual(panelRect.right + 8);
    expect(freshRect.top).toBeGreaterThanOrEqual(panelRect.top - 8);
  });

  it("clears the hidden-tab unread dot when an unseen assistant card is deleted and still flags subsequent replies", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-tab-del-root");
    const unseenId = TreeNodeId.make("tc-tab-del-unseen");
    const nextReplyId = TreeNodeId.make("tc-tab-del-next");

    const base: TreeChatSnapshot = {
      threadId,
      latestSeq: 1,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "user",
          text: "Question",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
      ],
    };
    setSnapshot(base);

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "640px", height: "420px", display: "flex", flexDirection: "column" }}>
          <div className="relative inline-flex" data-testid="tab-icon-hidden-del">
            <TreeChatTabIcon threadRef={threadRef} />
          </div>
          <TreeChatPanel threadRef={threadRef} visible={false} />
        </div>
      </RegistryContext.Provider>,
    );

    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).toBeNull();

    // Unseen assistant card arrives while hidden -> tab unread dot appears.
    const withUnseen = applyTreeChatStreamEvent(base, {
      type: "node.added",
      threadId,
      latestSeq: 2,
      node: {
        id: unseenId,
        threadId,
        parents: [rootId],
        role: "assistant",
        text: "Draft reply to be deleted",
        quote: null,
        sourceRunId: null,
        editedFromId: null,
        createdAt: "2026-12-09T01:00:10.000Z",
        seq: 2,
        reactions: [],
        doneOverride: null,
      },
    })!;
    await act(async () => {
      setSnapshot(withUnseen);
    });
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).not.toBeNull();

    // Deleting that unseen card while hidden clears the tab unread dot and bumps latestSeq monotonically.
    const afterDelete = applyTreeChatStreamEvent(withUnseen, {
      type: "nodes.deleted",
      threadId,
      deletedIds: [unseenId],
      updatedNodes: [],
      latestSeq: 3,
    })!;
    await act(async () => {
      setSnapshot(afterDelete);
    });
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).toBeNull();

    // Next assistant card arrives with seq 4 (> monotonic latestSeq 3) -> tab unread dot lights up again.
    const withNext = applyTreeChatStreamEvent(afterDelete, {
      type: "node.added",
      threadId,
      latestSeq: 4,
      node: {
        id: nextReplyId,
        threadId,
        parents: [rootId],
        role: "assistant",
        text: "Final reply after delete",
        quote: null,
        sourceRunId: null,
        editedFromId: null,
        createdAt: "2026-12-09T01:00:20.000Z",
        seq: 4,
        reactions: [],
        doneOverride: null,
      },
    })!;
    await act(async () => {
      setSnapshot(withNext);
    });
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).not.toBeNull();
  });

  it("culls far-offscreen cards with hidden=until-found, reveals on beforematch, and unhides on Fit All", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-cull-root");
    const nodes: Array<TreeChatNode> = [
      {
        id: rootId,
        threadId,
        parents: [],
        role: "user",
        text: "Root topic for wide culling tree",
        quote: null,
        sourceRunId: null,
        editedFromId: null,
        createdAt: "2026-12-09T01:00:00.000Z",
        seq: 1,
        reactions: [],
        doneOverride: null,
      },
      ...Array.from({ length: 18 }, (_, index) => ({
        id: TreeNodeId.make(`tc-cull-b${index + 1}`),
        threadId,
        parents: [rootId],
        role: "assistant" as const,
        text: `Branch ${index + 1} content with unique token FIND_ME_${index + 1}.`,
        quote: null,
        sourceRunId: null,
        editedFromId: null,
        createdAt: `2026-12-09T01:00:${String(index + 2).padStart(2, "0")}.000Z`,
        seq: index + 2,
        reactions: [],
        doneOverride: null,
      })),
    ];
    setSnapshot({
      threadId,
      latestSeq: nodes.length,
      compactions: [],
      nodes,
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "640px", height: "480px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    const farCard = screen.container.querySelector<HTMLElement>('[data-node-id="tc-cull-b1"]')!;
    const rootCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;

    // Far-offscreen card becomes hidden="until-found" on idle while centered root stays visible.
    await vi.waitFor(() => {
      expect(farCard.getAttribute("hidden")).toBe("until-found");
    });
    expect(rootCard.hasAttribute("hidden")).toBe(false);

    // Browser Ctrl+F match (beforematch) reveals the far card and pans camera toward it.
    const camXBefore = Number(panelEl.getAttribute("data-camera-x"));
    await act(async () => {
      farCard.dispatchEvent(new Event("beforematch", { bubbles: true }));
      farCard.removeAttribute("hidden");
    });
    await vi.waitFor(() => {
      expect(Number(panelEl.getAttribute("data-camera-x"))).not.toBe(camXBefore);
    });
    expect(farCard.hasAttribute("hidden")).toBe(false);

    // Fit All unhides all cards so the entire overview renders cleanly.
    await userEvent.click(
      screen.container.querySelector<HTMLButtonElement>('[data-slot="tree-chat-fit-all-trigger"]')!,
    );
    await vi.waitFor(() => {
      const hiddenCards = [
        ...screen.container.querySelectorAll<HTMLElement>('[data-slot="tree-chat-card"]'),
      ].filter((card) => card.hasAttribute("hidden"));
      expect(hiddenCards).toHaveLength(0);
    });
  });

  it("keeps the focused inline reply composer above an overlapping lower card with an open composer", async () => {
    using _scope = useTreeChatTestScope();
    const upperId = TreeNodeId.make("tc-stack-upper");
    const lowerId = TreeNodeId.make("tc-stack-lower");
    setSnapshot({
      threadId,
      latestSeq: 2,
      compactions: [],
      nodes: [
        {
          id: upperId,
          threadId,
          parents: [],
          role: "assistant",
          text: "Upper card message.",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: lowerId,
          threadId,
          parents: [upperId],
          role: "user",
          text: "Lower card message that sits directly below the upper card's floating composer.\n\nSecond paragraph keeps the lower half of this card uncovered below the upper composer.",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-09T01:00:05.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "400px", height: "720px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    const upperCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${upperId}"]`)!;
    const lowerCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${lowerId}"]`)!;

    // Open the lower card's inline composer first, then focus the upper card and open its composer.
    await userEvent.click(lowerCard.querySelector("article")!);
    await userEvent.click(lowerCard.querySelector('[data-slot="tree-chat-reply-trigger"]')!);
    await vi.waitFor(() => {
      expect(lowerCard.querySelector('[data-slot="tree-chat-inline-composer"]')).not.toBeNull();
    });

    await userEvent.click(upperCard.querySelector("article")!);
    await userEvent.click(upperCard.querySelector('[data-slot="tree-chat-reply-trigger"]')!);
    const upperComposer = await vi.waitFor(() => {
      const el = upperCard.querySelector<HTMLElement>('[data-slot="tree-chat-inline-composer"]');
      expect(el).not.toBeNull();
      return el!;
    });
    const upperInput = upperComposer.querySelector<HTMLTextAreaElement>(
      '[data-slot="tree-chat-composer-input"]',
    )!;
    const upperSend = upperComposer.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-composer-submit"]',
    )!;
    await userEvent.type(upperInput, "Reply to upper");

    const hitElementAtCenter = (el: HTMLElement): Element | null => {
      const rect = el.getBoundingClientRect();
      return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    };

    // Sanity-check that the upper composer's Send button actually overlaps the lower card box.
    const sendRect = upperSend.getBoundingClientRect();
    const lowerArticleRect = lowerCard.querySelector("article")!.getBoundingClientRect();
    expect(sendRect.bottom).toBeGreaterThan(lowerArticleRect.top);

    // 1. Focused upper card's composer must paint and hit-test above the unfocused lower card.
    expect(upperCard.dataset.focused).toBe("true");
    expect(lowerCard.dataset.focused).toBe("false");
    expect(upperComposer.contains(hitElementAtCenter(upperSend))).toBe(true);

    // 2. Focusing the lower card brings it on top; clicking back into the upper composer's visible
    //    textarea re-focuses the upper card so its Send button is uncovered and clickable.
    const upperComposerRect = upperComposer.getBoundingClientRect();
    expect(lowerArticleRect.bottom).toBeGreaterThan(upperComposerRect.bottom + 8);
    await userEvent.click(lowerCard.querySelector("article")!, {
      position: { x: 24, y: Math.floor(lowerArticleRect.height - 12) },
    });
    expect(lowerCard.dataset.focused).toBe("true");
    expect(upperCard.dataset.focused).toBe("false");
    expect(lowerCard.contains(hitElementAtCenter(upperSend))).toBe(true);

    await userEvent.click(upperInput, { position: { x: 24, y: 8 } });
    expect(upperCard.dataset.focused).toBe("true");
    expect(lowerCard.dataset.focused).toBe("false");
    expect(upperComposer.contains(hitElementAtCenter(upperSend))).toBe(true);

    // Submitting via real click succeeds rather than clicking through to the lower card.
    await userEvent.click(upperSend);
    await vi.waitFor(() => {
      expect(mockState.posted).toHaveLength(1);
    });
    expect(mockState.posted[0]?.parentIds).toEqual([upperId]);
    expect(mockState.posted[0]?.text).toBe("Reply to upper");

    // 3. With the lower composer closed and no card focused, an open upper composer still floats
    //    above the unfocused idle lower card.
    const lowerCancel = [...lowerCard.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Cancel",
    )!;
    await userEvent.click(lowerCancel);
    expect(lowerCard.querySelector('[data-slot="tree-chat-inline-composer"]')).toBeNull();

    await userEvent.click(upperCard.querySelector("article")!);
    await userEvent.click(upperCard.querySelector('[data-slot="tree-chat-reply-trigger"]')!);
    const reopenedComposer = upperCard.querySelector<HTMLElement>(
      '[data-slot="tree-chat-inline-composer"]',
    )!;
    const reopenedSend = reopenedComposer.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-composer-submit"]',
    )!;
    expect(reopenedComposer.contains(hitElementAtCenter(reopenedSend))).toBe(true);
    // Single-clicking empty canvas dismisses the transient composer while keeping upperCard focused.
    await userEvent.click(panelEl, { position: { x: 10, y: 10 } });
    expect(upperCard.querySelector('[data-slot="tree-chat-inline-composer"]')).toBeNull();
    expect(upperCard.dataset.focused).toBe("true");
    expect(lowerCard.dataset.focused).toBe("false");
  });

  it("pins any card unread on user 👀 across focus, tab switches, Dim Resolved, and offscreen panning, ignoring assistant 👀", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-eye-root");
    const repliedId = TreeNodeId.make("tc-eye-replied");
    const childId = TreeNodeId.make("tc-eye-child");
    const assistantEyeId = TreeNodeId.make("tc-eye-assistant-only");

    setSnapshot({
      threadId,
      latestSeq: 4,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "user",
          text: "Root user card",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-13T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: repliedId,
          threadId,
          parents: [rootId],
          role: "assistant",
          text: "Assistant card with follow-up reply",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-13T01:00:05.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
        {
          id: childId,
          threadId,
          parents: [repliedId],
          role: "user",
          text: "Follow-up leaf",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-13T01:00:10.000Z",
          seq: 3,
          reactions: [],
          doneOverride: null,
        },
        {
          id: assistantEyeId,
          threadId,
          parents: [rootId],
          role: "assistant",
          text: "Assistant reacted with eyes only",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-13T01:00:15.000Z",
          seq: 4,
          reactions: [
            {
              actor: "assistant",
              emoji: "👀",
              createdAt: "2026-12-13T01:00:20.000Z",
            },
          ],
          doneOverride: null,
        },
      ],
    });

    const renderWithTab = (showPanel: boolean) => (
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "900px", height: "640px", display: "flex", flexDirection: "column" }}>
          <div className="relative inline-flex" data-testid="tab-icon">
            <TreeChatTabIcon threadRef={threadRef} />
          </div>
          {showPanel ? <TreeChatPanel threadRef={threadRef} visible={true} /> : null}
        </div>
      </RegistryContext.Provider>
    );

    await using screen = await render(renderWithTab(true));

    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    const rootCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;
    const repliedCard = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${repliedId}"]`,
    )!;
    const assistantEyeCard = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${assistantEyeId}"]`,
    )!;

    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).toBeNull();
    expect(screen.container.querySelector('[data-slot="tree-chat-offscreen-unread"]')).toBeNull();
    expect(assistantEyeCard.querySelector('[data-slot="tree-chat-card-unread"]')).toBeNull();
    // Assistant's own 👀 reaction does not auto-complete an assistant card.
    expect(assistantEyeCard.dataset.done).toBe("false");
    expect(assistantEyeCard.dataset.resolved).toBe("false");

    const hideResolvedBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-hide-resolved-trigger"]',
    )!;
    await userEvent.click(hideResolvedBtn);
    expect(rootCard.dataset.dimmed).toBe("true");
    expect(repliedCard.dataset.dimmed).toBe("true");
    expect(assistantEyeCard.dataset.dimmed).toBe("false");

    await userEvent.click(repliedCard);
    await userEvent.click(
      repliedCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-react-trigger"]')!,
    );
    const eyeOption = await vi.waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(
        '[data-slot="tree-chat-reaction-option"][data-emoji="👀"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    await userEvent.click(eyeOption);

    expect(repliedCard.querySelector('[data-slot="tree-chat-card-unread"]')).not.toBeNull();
    expect(repliedCard.dataset.unseen).toBe("true");
    expect(repliedCard.dataset.resolved).toBe("false");
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).not.toBeNull();

    await userEvent.dblClick(panelEl, { position: { x: 10, y: 10 } });
    expect(repliedCard.dataset.focused).toBe("false");
    expect(repliedCard.dataset.dimmed).toBe("false");
    expect(repliedCard.querySelector('[data-slot="tree-chat-card-unread"]')).not.toBeNull();

    await userEvent.click(repliedCard);
    expect(repliedCard.querySelector('[data-slot="tree-chat-card-unread"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).not.toBeNull();

    await screen.rerender(renderWithTab(false));
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).not.toBeNull();

    await screen.rerender(renderWithTab(true));
    const remountedPanel = screen.container.querySelector<HTMLElement>(
      '[data-slot="tree-chat-panel"]',
    )!;
    const remountedReplied = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${repliedId}"]`,
    )!;
    expect(remountedReplied.querySelector('[data-slot="tree-chat-card-unread"]')).not.toBeNull();
    expect(remountedReplied.dataset.dimmed).toBe("false");
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-slot="tree-chat-offscreen-unread"]')).toBeNull();

    await act(async () => {
      dragPanCanvas(remountedPanel, 1800, 0, 71);
    });
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector('[data-slot="tree-chat-offscreen-unread"]'),
      ).not.toBeNull();
    });

    await act(async () => {
      dragPanCanvas(remountedPanel, -1800, 0, 72);
    });
    await vi.waitFor(() => {
      expect(screen.container.querySelector('[data-slot="tree-chat-offscreen-unread"]')).toBeNull();
    });

    await userEvent.dblClick(remountedPanel, { position: { x: 10, y: 10 } });
    await userEvent.click(
      remountedReplied.querySelector<HTMLButtonElement>(
        '[data-slot="tree-chat-reaction-pill"][data-emoji="👀"]',
      )!,
    );
    expect(remountedReplied.querySelector('[data-slot="tree-chat-card-unread"]')).toBeNull();
    expect(remountedReplied.dataset.resolved).toBe("true");
    expect(remountedReplied.dataset.dimmed).toBe("true");
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).toBeNull();

    const remountedRoot = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${rootId}"]`,
    )!;
    await userEvent.click(remountedRoot);
    await userEvent.click(
      remountedRoot.querySelector<HTMLButtonElement>('[data-slot="tree-chat-react-trigger"]')!,
    );
    const rootEyeOption = await vi.waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(
        '[data-slot="tree-chat-reaction-option"][data-emoji="👀"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    await userEvent.click(rootEyeOption);
    expect(remountedRoot.querySelector('[data-slot="tree-chat-card-unread"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).not.toBeNull();

    await userEvent.click(
      remountedRoot.querySelector<HTMLButtonElement>(
        '[data-slot="tree-chat-reaction-pill"][data-emoji="👀"]',
      )!,
    );
    expect(remountedRoot.querySelector('[data-slot="tree-chat-card-unread"]')).toBeNull();
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).toBeNull();

    const remountedAssistantEye = screen.container.querySelector<HTMLElement>(
      `[data-node-id="${assistantEyeId}"]`,
    )!;
    await userEvent.click(
      remountedAssistantEye.querySelector<HTMLButtonElement>(
        '[data-slot="tree-chat-reaction-pill"][data-emoji="👀"]',
      )!,
    );
    expect(
      remountedAssistantEye.querySelector('[data-slot="tree-chat-card-unread"]'),
    ).not.toBeNull();
    expect(remountedAssistantEye.dataset.resolved).toBe("false");
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).not.toBeNull();

    await userEvent.click(
      remountedAssistantEye.querySelector<HTMLButtonElement>(
        '[data-slot="tree-chat-reaction-pill"][data-emoji="👀"]',
      )!,
    );
    expect(remountedAssistantEye.querySelector('[data-slot="tree-chat-card-unread"]')).toBeNull();
    expect(remountedAssistantEye.dataset.resolved).toBe("false");
    expect(remountedAssistantEye.dataset.dimmed).toBe("false");
    expect(screen.container.querySelector('[data-slot="tree-chat-tab-unread"]')).toBeNull();
  });

  it("auto-grows inline, floating root, and empty-tree composers up to 6 lines before vertically scrolling", async () => {
    using _scope = useTreeChatTestScope();
    const lines = (count: number) =>
      Array.from({ length: count }, (_, index) => `Line ${index + 1} content`).join("\n");
    const lineHeightOf = (el: HTMLTextAreaElement) =>
      Number.parseFloat(getComputedStyle(el).lineHeight);

    // 1. Empty-tree root composer starts at ~3 lines, grows through 6 lines, caps and scrolls at 9 lines.
    setSnapshot({
      threadId,
      latestSeq: 0,
      compactions: [],
      nodes: [],
    });

    {
      await using emptyScreen = await render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <div style={{ width: "540px", height: "640px", display: "flex" }}>
            <TreeChatPanel threadRef={threadRef} visible={true} />
          </div>
        </RegistryContext.Provider>,
      );

      const emptyInput = emptyScreen.container.querySelector<HTMLTextAreaElement>(
        '[data-slot="tree-chat-empty"] [data-slot="tree-chat-root-input"]',
      )!;
      const emptyLh = lineHeightOf(emptyInput);
      const emptyCompactHeight = emptyInput.clientHeight;
      expect(Math.abs(emptyCompactHeight - emptyLh * 3)).toBeLessThanOrEqual(1);
      expect(emptyInput.scrollHeight).toBeLessThanOrEqual(emptyCompactHeight + 1);

      await userEvent.fill(emptyInput, lines(5));
      expect(emptyInput.clientHeight).toBeGreaterThan(emptyLh * 4.5);
      expect(emptyInput.clientHeight).toBeLessThanOrEqual(Math.ceil(emptyLh * 6));
      expect(emptyInput.scrollHeight).toBeLessThanOrEqual(emptyInput.clientHeight + 1);

      await userEvent.fill(emptyInput, lines(9));
      const emptyMaxHeight = emptyInput.clientHeight;
      expect(Math.abs(emptyMaxHeight - Math.ceil(emptyLh * 6))).toBeLessThanOrEqual(1);
      expect(emptyInput.scrollHeight).toBeGreaterThan(emptyMaxHeight + emptyLh * 2);

      // Clearing shrinks the empty-tree composer back to its 3-line floor and clears rootDraft.
      await userEvent.clear(emptyInput);
      expect(emptyInput.clientHeight).toBe(emptyCompactHeight);
      expect(emptyInput.scrollHeight).toBeLessThanOrEqual(emptyCompactHeight + 1);
    }

    // 2. Non-empty tree: inline reply/edit and floating root composers start compact (~2 lines).
    const rootId = TreeNodeId.make("tc-autosize-root");
    const userId = TreeNodeId.make("tc-autosize-user");
    setSnapshot({
      threadId,
      latestSeq: 2,
      compactions: [],
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "assistant",
          text: "Discuss the composer sizing behavior.",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-14T00:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: userId,
          threadId,
          parents: [rootId],
          role: "user",
          text: lines(9),
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-14T00:00:05.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "540px", height: "640px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    const rootCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;
    await userEvent.click(rootCard.querySelector("article")!);
    await userEvent.click(rootCard.querySelector('[data-slot="tree-chat-reply-trigger"]')!);
    const replyInput = await vi.waitFor(() => {
      const el = rootCard.querySelector<HTMLTextAreaElement>(
        '[data-slot="tree-chat-composer-input"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    const lh = lineHeightOf(replyInput);
    const compactHeight = replyInput.clientHeight;
    expect(Math.abs(compactHeight - lh * 2)).toBeLessThanOrEqual(1);
    expect(replyInput.scrollHeight).toBeLessThanOrEqual(compactHeight + 1);

    await userEvent.fill(replyInput, lines(4));
    const fourLineHeight = replyInput.clientHeight;
    expect(fourLineHeight).toBeGreaterThan(compactHeight + lh * 1.5);
    expect(replyInput.scrollHeight).toBeLessThanOrEqual(fourLineHeight + 1);

    await userEvent.fill(replyInput, lines(6));
    const sixLineHeight = replyInput.clientHeight;
    expect(sixLineHeight).toBeGreaterThan(fourLineHeight + lh * 1.5);
    expect(Math.abs(sixLineHeight - Math.ceil(lh * 6))).toBeLessThanOrEqual(1);
    expect(replyInput.scrollHeight).toBeLessThanOrEqual(sixLineHeight + 1);

    await userEvent.fill(replyInput, lines(10));
    expect(replyInput.clientHeight).toBe(sixLineHeight);
    expect(replyInput.scrollHeight).toBeGreaterThan(sixLineHeight + lh * 3);

    // Wheel over an overflowing composer scrolls the textarea instead of zooming the canvas.
    const zoomBeforeWheel = panelEl.dataset.cameraZoom;
    const wheelEvent = new WheelEvent("wheel", {
      deltaY: 60,
      bubbles: true,
      cancelable: true,
    });
    replyInput.dispatchEvent(wheelEvent);
    expect(wheelEvent.defaultPrevented).toBe(false);
    expect(panelEl.dataset.cameraZoom).toBe(zoomBeforeWheel);

    // Reducing content shrinks the textarea back down to its 2-line floor.
    await userEvent.fill(replyInput, "Short again");
    expect(replyInput.clientHeight).toBe(compactHeight);
    expect(replyInput.scrollHeight).toBeLessThanOrEqual(compactHeight + 1);

    // Opening Edit on a 9-line user card starts already grown and capped at 6 lines with scroll.
    const userCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${userId}"]`)!;
    await userEvent.click(userCard.querySelector("article")!);
    await userEvent.click(userCard.querySelector('[data-slot="tree-chat-edit-trigger"]')!);
    const editInput = await vi.waitFor(() => {
      const el = userCard.querySelector<HTMLTextAreaElement>(
        '[data-slot="tree-chat-composer-input"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    expect(editInput.clientHeight).toBe(sixLineHeight);
    expect(editInput.scrollHeight).toBeGreaterThan(sixLineHeight + lh * 2);

    // Floating root composer starts compact (~2 lines), grows to 6 lines, and caps with scroll.
    await userEvent.click(
      screen.container.querySelector('[data-slot="tree-chat-new-root-trigger"]')!,
    );
    const floatingRootInput = await vi.waitFor(() => {
      const el = screen.container.querySelector<HTMLTextAreaElement>(
        '[data-slot="tree-chat-root-composer"] [data-slot="tree-chat-root-input"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });
    expect(floatingRootInput.clientHeight).toBe(compactHeight);
    expect(floatingRootInput.scrollHeight).toBeLessThanOrEqual(compactHeight + 1);

    await userEvent.fill(floatingRootInput, lines(6));
    expect(floatingRootInput.clientHeight).toBe(sixLineHeight);
    expect(floatingRootInput.scrollHeight).toBeLessThanOrEqual(sixLineHeight + 1);

    await userEvent.fill(floatingRootInput, lines(9));
    expect(floatingRootInput.clientHeight).toBe(sixLineHeight);
    expect(floatingRootInput.scrollHeight).toBeGreaterThan(sixLineHeight + lh * 2);
  });

  it("anchors B on A->B focus switch, toggles manual done locks, and transitions smoothly to zoomed-out canvas", async () => {
    using _scope = useTreeChatTestScope();
    const topId = TreeNodeId.make("tc-b1-top");
    const bottomId = TreeNodeId.make("tc-b1-bottom");
    const longText = Array.from(
      { length: 7 },
      (_, index) => `Section ${index + 1}: Architectural tradeoff details for anchor stability.`,
    ).join("\n\n");

    setSnapshot({
      threadId,
      latestSeq: 2,
      compactions: [],
      nodes: [
        {
          id: topId,
          threadId,
          parents: [],
          role: "assistant",
          text: longText,
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-14T01:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: bottomId,
          threadId,
          parents: [topId],
          role: "user",
          text: "Follow-up question below the tall parent card",
          quote: "Architectural tradeoff details",
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-14T01:00:05.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "900px", height: "720px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    const stageEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-stage"]')!;
    const zoomCanvas = screen.container.querySelector<HTMLCanvasElement>(
      '[data-slot="tree-chat-zoom-canvas"]',
    )!;
    const topCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${topId}"]`)!;
    const bottomCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${bottomId}"]`)!;

    // Quote-reply does not auto-complete the parent assistant card.
    expect(topCard.dataset.done).toBe("false");
    expect(bottomCard.dataset.done).toBe("false");

    // Expand top card A, then click bottom card B -> B's top edge stays pinned on screen (0px drift).
    await userEvent.click(topCard);
    expect(topCard.dataset.expanded).toBe("true");
    await vi.waitFor(() => {
      expect(bottomCard.getAnimations()).toHaveLength(0);
    });
    const bottomTopBeforeSwitch = bottomCard.getBoundingClientRect().top;

    await userEvent.click(bottomCard);
    expect(bottomCard.dataset.expanded).toBe("true");
    expect(topCard.dataset.expanded).toBe("false");
    const bottomTopAfterSwitch = bottomCard.getBoundingClientRect().top;
    expect(Math.abs(bottomTopAfterSwitch - bottomTopBeforeSwitch)).toBeLessThanOrEqual(2);

    // Manual done toggle locks to "done", then toggles back to match autoDone -> unlocks (null).
    const doneBtn = bottomCard.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-done-trigger"]',
    )!;
    expect(doneBtn.dataset.doneState).toBe("undone");
    expect(doneBtn.dataset.doneMode).toBe("auto");
    await userEvent.click(doneBtn);
    expect(mockState.doneOverrides[0]).toEqual({
      threadId,
      nodeId: bottomId,
      doneOverride: "done",
    });
    expect(bottomCard.dataset.done).toBe("true");
    expect(bottomCard.dataset.doneOverride).toBe("done");

    await userEvent.click(doneBtn);
    expect(mockState.doneOverrides[1]).toEqual({
      threadId,
      nodeId: bottomId,
      doneOverride: null,
    });
    expect(bottomCard.dataset.done).toBe("false");
    expect(bottomCard.dataset.doneOverride).toBe("auto");

    // Zooming out below 42% switches to zoomed-out canvas, collapses focus, shows hover preview,
    // and clicking a zoomed-out block zooms smoothly back to readable mode focused on that card.
    const zoomOutBtn = screen.container.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-zoom-out-trigger"]',
    )!;
    for (let step = 0; step < 8 && Number(panelEl.dataset.cameraZoom) >= 0.42; step += 1) {
      await userEvent.click(zoomOutBtn);
    }
    expect(panelEl.dataset.zoomMode).toBe("overview");
    expect(stageEl.style.visibility).toBe("hidden");
    expect(zoomCanvas.style.display).toBe("block");
    expect(bottomCard.dataset.expanded).toBe("false");

    const topRectOverview = topCard.getBoundingClientRect();
    const hitX = topRectOverview.left + topRectOverview.width / 2;
    const hitY = topRectOverview.top + topRectOverview.height / 2;

    await act(async () => {
      panelEl.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 70,
          pointerType: "mouse",
          buttons: 0,
          clientX: hitX,
          clientY: hitY,
        }),
      );
    });
    const preview = screen.container.querySelector<HTMLElement>(
      '[data-slot="tree-chat-zoom-preview"]',
    );
    expect(preview).not.toBeNull();
    expect(preview?.textContent).toContain("Section 1:");
    expect(preview?.textContent).toContain("Assistant · Undone");

    await act(async () => {
      panelEl.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 71,
          pointerType: "mouse",
          button: 0,
          clientX: hitX,
          clientY: hitY,
        }),
      );
      panelEl.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 71,
          pointerType: "mouse",
          button: 0,
          clientX: hitX,
          clientY: hitY,
        }),
      );
    });
    expect(panelEl.dataset.zoomMode).toBe("read");
    expect(Number(panelEl.dataset.cameraZoom)).toBeGreaterThanOrEqual(0.42);
    expect(topCard.dataset.expanded).toBe("true");
  });

  it("renders interactive charts, code diffs, figure-first visual clamping, image lightbox, and clickable local file links", async () => {
    using _scope = useTreeChatTestScope();
    const chartId = TreeNodeId.make("tc-rich-chart");
    const diffId = TreeNodeId.make("tc-rich-diff");
    const mediaId = TreeNodeId.make("tc-rich-media");
    const longLead = Array.from(
      { length: 6 },
      (_, idx) => `Lead paragraph ${idx + 1}: summarizing canvas frame timing across zoom levels.`,
    ).join("\n\n");
    const longDiffLines = Array.from({ length: 12 }, (_, idx) =>
      idx % 2 === 0 ? `-const oldMetric${idx} = ${idx};` : `+const nextMetric${idx} = ${idx + 1};`,
    ).join("\n");

    setSnapshot({
      threadId,
      latestSeq: 3,
      compactions: [],
      nodes: [
        {
          id: chartId,
          threadId,
          parents: [],
          role: "assistant",
          text: [
            longLead,
            "",
            "```tree-chart",
            JSON.stringify({
              type: "bar-chart",
              title: "Render budget",
              unit: "ms",
              series: [
                { label: "Canvas", value: 12, color: "live" },
                { label: "Layout", value: 4, color: "blue" },
              ],
            }),
            "```",
          ].join("\n"),
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-14T02:00:00.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
        {
          id: diffId,
          threadId,
          parents: [chartId],
          role: "assistant",
          text: [
            "Proposed clamp tweak:",
            "",
            '```diff title="TreeChatCard.tsx"',
            longDiffLines,
            "```",
          ].join("\n"),
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-14T02:00:05.000Z",
          seq: 2,
          reactions: [],
          doneOverride: null,
        },
        {
          id: mediaId,
          threadId,
          parents: [chartId],
          role: "assistant",
          text: [
            "Reference spec [notes.md](/home/dev/notes.md) and mockup:",
            "",
            `![Canvas diagram](${window.location.origin}/favicon.ico "Architecture overview")`,
          ].join("\n"),
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-14T02:00:10.000Z",
          seq: 3,
          reactions: [],
          doneOverride: null,
        },
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "1100px", height: "800px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible={true} />
        </div>
      </RegistryContext.Provider>,
    );

    const chartCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${chartId}"]`)!;
    const diffCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${diffId}"]`)!;
    const mediaCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${mediaId}"]`)!;

    // Visual card compacts lead prose while leaving the bar chart completely visible.
    expect(chartCard.dataset.richKind).toBe("visual");
    expect(chartCard.dataset.clamped).toBe("true");
    const leadProse = chartCard.querySelector<HTMLElement>(
      '[data-slot="tree-chat-prose-segment"][data-prose-position="lead"]',
    )!;
    expect(leadProse.getBoundingClientRect().height).toBeLessThanOrEqual(74);
    const barBlock = chartCard.querySelector<HTMLElement>('[data-rich-type="bar-chart"]')!;
    expect(barBlock.getBoundingClientRect().height).toBeGreaterThan(40);

    // Hovering a chart bar shows tooltip; clicking it opens the inline reply composer with the quote.
    const firstBarHit = barBlock.querySelector<HTMLElement>('[data-slot="tree-chat-rich-hit"]')!;
    await userEvent.hover(firstBarHit);
    const tooltip = document.querySelector<HTMLElement>('[data-slot="tree-chat-rich-tooltip"]')!;
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.textContent).toContain("Canvas: 12ms");

    await userEvent.click(firstBarHit);
    expect(tooltip.hidden).toBe(true);
    expect(chartCard.dataset.expanded).toBe("true");
    const chartComposer = chartCard.querySelector<HTMLElement>(
      '[data-slot="tree-chat-inline-composer"]',
    );
    expect(chartComposer).not.toBeNull();
    expect(chartComposer?.textContent).toContain("Render budget · Canvas: 12ms");
    expect(leadProse.getBoundingClientRect().height).toBeGreaterThan(100);

    // Code-diff card clamps long diffs when collapsed and supports click-to-quote on diff lines.
    expect(diffCard.dataset.richKind).toBe("code-diff");
    expect(diffCard.dataset.clamped).toBe("true");
    const diffWrap = diffCard.querySelector<HTMLElement>('[data-slot="tree-chat-diff-wrap"]')!;
    expect(diffWrap.getBoundingClientRect().height).toBeLessThanOrEqual(116);
    const firstDiffLine = diffCard.querySelector<HTMLElement>('[data-slot="tree-chat-rich-hit"]')!;
    await userEvent.click(firstDiffLine);
    expect(diffCard.dataset.expanded).toBe("true");
    expect(diffWrap.getBoundingClientRect().height).toBeGreaterThan(150);
    const diffComposer = diffCard.querySelector<HTMLElement>(
      '[data-slot="tree-chat-inline-composer"]',
    );
    expect(diffComposer?.textContent).toContain("TreeChatCard.tsx: - const oldMetric0 = 0;");

    // Clickable local file link opens the file in the right panel store.
    const fileChip = mediaCard.querySelector<HTMLElement>(
      '[data-slot="tree-chat-file-link"] a, [data-slot="tree-chat-file-link"] button',
    );
    expect(fileChip).not.toBeNull();
    await userEvent.click(fileChip!);
    const panelState = useRightPanelStore.getState().byThreadKey[`${environmentId}:${threadId}`];
    expect(panelState?.surfaces.some((surface) => surface.kind === "file")).toBe(true);

    // Clicking the embedded image opens the quiet lightbox; Escape closes it.
    const imageTrigger = mediaCard.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-image-trigger"]',
    )!;
    await userEvent.click(imageTrigger);
    const lightbox = document.querySelector<HTMLElement>('[data-slot="tree-chat-image-lightbox"]');
    expect(lightbox).not.toBeNull();
    expect(
      lightbox?.querySelector<HTMLElement>('[data-slot="tree-chat-lightbox-caption"]')?.textContent,
    ).toBe("Architecture overview");
    await userEvent.keyboard("{Escape}");
    expect(document.querySelector('[data-slot="tree-chat-image-lightbox"]')).toBeNull();

    // Clicking the image caption opens an inline reply composer quoting the figure.
    const captionHit = mediaCard.querySelector<HTMLElement>(
      '[data-slot="tree-chat-image-caption"]',
    )!;
    await userEvent.click(captionHit);
    const mediaComposer = mediaCard.querySelector<HTMLElement>(
      '[data-slot="tree-chat-inline-composer"]',
    );
    expect(mediaComposer?.textContent).toContain("Architecture overview");
  });

  it("opens settled card and empty-canvas right-click menus at readable and overview zoom, dispatches single-agent actions, expands consolidated subtrees, refreshes unread dots on in-place updates, and reports viewport visibility", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-b3-root");
    const userChildId = TreeNodeId.make("tc-b3-user");
    const leafId = TreeNodeId.make("tc-b3-leaf");
    const hiddenRootId = TreeNodeId.make("tc-b3-hidden-root");
    const hiddenChildId = TreeNodeId.make("tc-b3-hidden-child");
    const summaryId = TreeNodeId.make("tc-b3-summary");
    const card = (
      id: TreeNodeId,
      seq: number,
      parents: ReadonlyArray<TreeNodeId>,
      role: "user" | "assistant",
      text: string,
      extra?: Partial<TreeChatNode>,
    ): TreeChatNode => ({
      id,
      threadId,
      parents: [...parents],
      role,
      text,
      quote: null,
      sourceRunId: null,
      editedFromId: null,
      createdAt: `2026-12-14T10:00:0${seq}.000Z`,
      seq,
      reactions: [],
      doneOverride: null,
      ...extra,
    });

    setSnapshot({
      threadId,
      latestSeq: 6,
      compactions: [],
      nodes: [
        card(rootId, 1, [], "assistant", "Root architecture topic", { doneOverride: "done" }),
        card(userChildId, 2, [rootId], "user", "User branch question"),
        card(leafId, 3, [userChildId], "assistant", "Assistant branch detail"),
        card(hiddenRootId, 4, [rootId], "assistant", "Hidden original branch root", {
          consolidatedById: summaryId,
        }),
        card(hiddenChildId, 5, [hiddenRootId], "user", "Hidden original detail", {
          consolidatedById: summaryId,
        }),
        card(summaryId, 6, [rootId], "assistant", "Consolidated summary of right branch", {
          consolidatedFromIds: [hiddenRootId, hiddenChildId],
        }),
      ],
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "1200px", height: "800px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible />
        </div>
      </RegistryContext.Provider>,
    );

    const q = (sel: string) => screen.container.querySelector<HTMLElement>(sel);
    const openMenu = (el: HTMLElement, dx = 20, dy = 20) => {
      const r = el.getBoundingClientRect();
      el.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: r.left + dx,
          clientY: r.top + dy,
        }),
      );
    };
    const panel = q('[data-slot="tree-chat-panel"]')!;
    const rootCard = q(`[data-node-id="${rootId}"]`)!;
    const userCard = q(`[data-node-id="${userChildId}"]`)!;
    const summaryCard = q(`[data-node-id="${summaryId}"]`)!;

    expect(q(`[data-node-id="${hiddenRootId}"]`)).toBeNull();
    expect(summaryCard.dataset.consolidated).toBe("true");
    expect(summaryCard.dataset.consolidatedCount).toBe("2");

    openMenu(rootCard);
    await vi.waitFor(() => expect(q('[data-slot="tree-chat-context-menu"]')).not.toBeNull());
    const menu = q('[data-slot="tree-chat-context-menu"]')!;
    expect(menu.dataset.menuKind).toBe("card");
    expect(
      [...menu.querySelectorAll<HTMLElement>('[data-slot="tree-chat-menu-item"]')].map(
        (i) => i.dataset.menuAction,
      ),
    ).toEqual([
      "card.tldr",
      "card.refresh",
      "card.consolidate_subtree",
      "card.toggle_subtree_done",
      "card.copy",
    ]);
    expect(menu.textContent).not.toContain("Export");
    expect(menu.textContent).not.toContain("Highlight");

    await userEvent.click(q('[data-menu-action="card.tldr"]')!);
    expect(mockState.dispatchedActions).toEqual([
      expect.objectContaining({ action: "card.tldr", nodeId: rootId }),
    ]);
    expect(mockState.posted).toHaveLength(0);

    // Agent in-place edit bumps updatedSeq while keeping done state; unread dot re-lights and clears on click.
    await act(() => {
      setSnapshot({
        ...mockState.snapshot!,
        latestSeq: 7,
        nodes: mockState.snapshot!.nodes.map((n) =>
          n.id === rootId ? { ...n, text: "Short TLDR architecture", updatedSeq: 7 } : n,
        ),
      });
    });
    await vi.waitFor(() =>
      expect(q(`[data-node-id="${rootId}"] [data-slot="tree-chat-card-unread"]`)).not.toBeNull(),
    );
    expect(q(`[data-node-id="${rootId}"]`)?.dataset.done).toBe("true");
    await userEvent.click(rootCard);
    expect(q(`[data-node-id="${rootId}"] [data-slot="tree-chat-card-unread"]`)).toBeNull();

    // Subtree batch done updates undone descendants, then Mark Subtree Undone flips the whole subtree.
    openMenu(userCard);
    await vi.waitFor(() => expect(q('[data-menu-action="card.delete"]')).not.toBeNull());
    await userEvent.click(q('[data-menu-action="card.toggle_subtree_done"]')!);
    await vi.waitFor(() =>
      expect(mockState.doneOverrides).toEqual([
        expect.objectContaining({ nodeId: leafId, doneOverride: "done" }),
      ]),
    );
    expect(q(`[data-node-id="${leafId}"]`)?.dataset.done).toBe("true");

    mockState.doneOverrides = [];
    openMenu(userCard);
    await vi.waitFor(() =>
      expect(q('[data-menu-action="card.toggle_subtree_done"]')?.textContent).toContain(
        "Mark Subtree Undone",
      ),
    );
    await userEvent.click(q('[data-menu-action="card.toggle_subtree_done"]')!);
    await vi.waitFor(() =>
      expect(mockState.doneOverrides).toEqual([
        expect.objectContaining({ nodeId: userChildId, doneOverride: "undone" }),
        expect.objectContaining({ nodeId: leafId, doneOverride: null }),
      ]),
    );

    // Consolidated summary card offers Expand Original Subtree and restores hidden sources.
    openMenu(summaryCard);
    await vi.waitFor(() => expect(q('[data-menu-action="card.expand_subtree"]')).not.toBeNull());
    expect(q('[data-menu-action="card.consolidate_subtree"]')).toBeNull();
    await userEvent.click(q('[data-menu-action="card.expand_subtree"]')!);
    expect(mockState.expandedConsolidated[0]?.nodeId).toBe(summaryId);
    await vi.waitFor(() => {
      expect(q(`[data-node-id="${hiddenRootId}"]`)).not.toBeNull();
      expect(q(`[data-node-id="${hiddenChildId}"]`)).not.toBeNull();
    });

    // Empty-canvas right-click opens tree-level actions.
    openMenu(panel, 12, 12);
    await vi.waitFor(() =>
      expect(q('[data-slot="tree-chat-context-menu"]')?.dataset.menuKind).toBe("canvas"),
    );
    expect(
      [
        ...q('[data-slot="tree-chat-context-menu"]')!.querySelectorAll<HTMLElement>(
          '[data-slot="tree-chat-menu-item"]',
        ),
      ].map((i) => i.dataset.menuAction),
    ).toEqual(["tree.check_gaps", "tree.organize"]);
    await userEvent.click(q('[data-menu-action="tree.check_gaps"]')!);
    expect(mockState.dispatchedActions.at(-1)).toMatchObject({ action: "tree.check_gaps" });

    // Settled viewport visibility reports focused + visible node IDs without raw coordinates/zoom.
    await vi.waitFor(() => {
      const vp = mockState.reportedViewports.at(-1);
      expect(vp?.focusedNodeId).toBe(rootId);
      expect(vp?.viewMode).toBe("read");
      expect(vp?.visibleNodeIds).toContain(rootId);
      expect(vp && ("x" in vp || "zoom" in vp)).toBe(false);
    });

    // Overview zoom hit-tests card blocks for card context menu and empty space for canvas menu.
    for (let i = 0; i < 6; i += 1) {
      await userEvent.click(q('[data-slot="tree-chat-zoom-out-trigger"]')!);
    }
    await vi.waitFor(() => expect(panel.dataset.zoomMode).toBe("overview"));
    const panelRect = panel.getBoundingClientRect();
    const camX = Number(panel.dataset.cameraX);
    const camY = Number(panel.dataset.cameraY);
    const camZoom = Number(panel.dataset.cameraZoom);
    const rootStyle = q(`[data-node-id="${rootId}"]`)!.style;
    const rootScreenX = Number.parseFloat(rootStyle.left) * camZoom + camX + 12;
    const rootScreenY = Number.parseFloat(rootStyle.top) * camZoom + camY + 10;
    panel.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: panelRect.left + rootScreenX,
        clientY: panelRect.top + rootScreenY,
      }),
    );
    await vi.waitFor(() => {
      const overviewMenu = q('[data-slot="tree-chat-context-menu"]');
      expect(overviewMenu?.dataset.menuKind).toBe("card");
      expect(overviewMenu?.dataset.targetNodeId).toBe(rootId);
    });
    await userEvent.keyboard("{Escape}");
    expect(q('[data-slot="tree-chat-context-menu"]')).toBeNull();
    await vi.waitFor(() => {
      const overviewVp = mockState.reportedViewports.at(-1);
      expect(overviewVp?.viewMode).toBe("overview");
      expect(overviewVp?.visibleNodeIds).toContain(rootId);
    });
  });

  it("handles Effect Cause edit failure messages and clipboard fallback when navigator.clipboard is missing", async () => {
    using _scope = useTreeChatTestScope();
    const rootId = TreeNodeId.make("tc-edit-copy-root");
    setSnapshot({
      threadId,
      nodes: [
        {
          id: rootId,
          threadId,
          parents: [],
          role: "user",
          text: "Original user card",
          quote: null,
          sourceRunId: null,
          editedFromId: null,
          createdAt: "2026-12-14T10:00:01.000Z",
          seq: 1,
          reactions: [],
          doneOverride: null,
        },
      ],
      compactions: [],
      latestSeq: 1,
    });

    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <div style={{ width: "1200px", height: "800px", display: "flex" }}>
          <TreeChatPanel threadRef={threadRef} visible />
        </div>
      </RegistryContext.Provider>,
    );
    const rootCard = screen.container.querySelector<HTMLElement>(`[data-node-id="${rootId}"]`)!;
    await userEvent.click(rootCard);
    await userEvent.click(
      rootCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-edit-trigger"]')!,
    );
    const editInput = rootCard.querySelector<HTMLTextAreaElement>(
      '[data-slot="tree-chat-composer-input"]',
    )!;
    await userEvent.clear(editInput);
    await userEvent.type(editInput, "Updated card text");

    // 1. Rollback / generic failure keeps editor open and reports save error.
    mockState.editFailNextMessage = "Failed to edit Tree Chat card: offline";
    await userEvent.click(
      rootCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-composer-submit"]')!,
    );
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain("Could not save edit.");
    });
    expect(rootCard.querySelector('[data-slot="tree-chat-composer-input"]')).not.toBeNull();

    // 2. Post-commit "Saved card ..." Effect Cause closes editor and shows the notification warning.
    mockState.editFailNextMessage = `Saved card ${rootId}, but failed to trigger agent: timeout`;
    await userEvent.click(
      rootCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-composer-submit"]')!,
    );
    await vi.waitFor(() => {
      expect(screen.container.textContent).toContain(
        "Edit saved, but the assistant could not be notified.",
      );
    });
    expect(rootCard.querySelector('[data-slot="tree-chat-composer-input"]')).toBeNull();

    // 3. Copy card text falls back to execCommand when navigator.clipboard is missing,
    // and reports an error when even execCommand fails.
    const clipboardDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, "clipboard");
    const execCommand = vi.spyOn(document, "execCommand").mockReturnValue(true);
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    try {
      const cardRect = rootCard.getBoundingClientRect();
      rootCard.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: cardRect.left + 20,
          clientY: cardRect.top + 20,
        }),
      );
      await vi.waitFor(() =>
        expect(screen.container.querySelector('[data-menu-action="card.copy"]')).not.toBeNull(),
      );
      await userEvent.click(
        screen.container.querySelector<HTMLElement>('[data-menu-action="card.copy"]')!,
      );
      await vi.waitFor(() => {
        expect(execCommand).toHaveBeenCalledWith("copy");
      });
      expect(screen.container.textContent).not.toContain("Could not copy card text.");

      execCommand.mockReturnValue(false);
      rootCard.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: cardRect.left + 20,
          clientY: cardRect.top + 20,
        }),
      );
      await vi.waitFor(() =>
        expect(screen.container.querySelector('[data-menu-action="card.copy"]')).not.toBeNull(),
      );
      await userEvent.click(
        screen.container.querySelector<HTMLElement>('[data-menu-action="card.copy"]')!,
      );
      await vi.waitFor(() => {
        expect(screen.container.textContent).toContain("Could not copy card text.");
      });
    } finally {
      execCommand.mockRestore();
      if (clipboardDesc) {
        Object.defineProperty(navigator, "clipboard", clipboardDesc);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    }
  });
});
