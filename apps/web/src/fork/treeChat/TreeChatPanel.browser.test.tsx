import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ThreadId,
  TreeNodeId,
  type TreeChatNode,
  type TreeChatPostUserNodeInput,
  type TreeChatSnapshot,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

const mockState = vi.hoisted(() => ({
  treeChatPanel: true as boolean | undefined,
  snapshot: null as TreeChatSnapshot | null,
  posted: [] as Array<TreeChatPostUserNodeInput>,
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
  };
});

import { useClosedViewStore } from "../../closedViewStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadHasModeSurface, useModeSurfaceActions } from "../dashboard/dashboardSurface";
import { sanitizeDisabledTreeChatState } from "./treeChatCapability";
import { TreeChatPanel } from "./TreeChatPanel";
import { TreeChatTabIcon } from "./TreeChatTabIcon";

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
    mockState.nextSeq = 10;
    mockState.snapshot = null;
    bumpCapability(true);
    window.localStorage.clear();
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
      { length: 14 },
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

    // Click overflowing assistant card -> expands in place.
    const collapsedHeight = childCard
      .querySelector('[data-slot="tree-chat-card-body"]')!
      .getBoundingClientRect().height;
    expect(collapsedHeight).toBeLessThanOrEqual(186);

    await userEvent.click(childCard);
    expect(childCard.getAttribute("data-expanded")).toBe("true");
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

    const quoteButton = childCard.querySelector<HTMLButtonElement>(
      '[data-slot="tree-chat-quote-action"]',
    );
    expect(quoteButton).not.toBeNull();
    await userEvent.click(quoteButton!);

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

    // Edit user card as sibling (editedFromId set, history preserved).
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
      rootCard.querySelector<HTMLButtonElement>('[data-slot="tree-chat-composer-submit"]')!,
    );

    expect(mockState.posted).toHaveLength(3);
    expect(mockState.posted[2]?.editedFromId).toBe(rootId);
    expect(mockState.posted[2]?.parentIds).toEqual([]);

    // Clicking empty canvas collapses expanded focus cleanly.
    const panelEl = screen.container.querySelector<HTMLElement>('[data-slot="tree-chat-panel"]')!;
    await act(async () => {
      window.getSelection()?.removeAllRanges();
      panelEl.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          pointerId: 1,
          clientX: 20,
          clientY: 20,
        }),
      );
      panelEl.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          button: 0,
          pointerId: 1,
          clientX: 20,
          clientY: 20,
        }),
      );
    });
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
});
