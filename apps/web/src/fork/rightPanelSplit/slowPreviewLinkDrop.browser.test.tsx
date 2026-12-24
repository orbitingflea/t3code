import "~/index.css";

import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { openUrlInPreview, type OpenPreviewMutation } from "~/browser/openFileInPreview";
import { resetPreviewStateForTests } from "~/previewStateStore";
import {
  type RightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { render } from "../../../test/render";
import { chatAnchorPanelLinks } from "./chatAnchorLink";
import { startPanelLinkDrag } from "./panelLinkDrag";
import { RightPanelSplitView } from "./RightPanelSplitView";

vi.mock("~/browser/previewRuntime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/browser/previewRuntime")>()),
  isPreviewAvailableFor: () => true,
  previewRuntimeFor: () => undefined,
}));

const environmentId = EnvironmentId.make("environment-local");
const ref = scopeThreadRef(environmentId, ThreadId.make("thread-slow-preview"));

const file = (name: string): RightPanelSurface => ({
  id: `file:${name}`,
  kind: "file",
  relativePath: name,
  revealLine: null,
  revealRequestId: 1,
});

const NO_HANDLERS = {
  ref: () => undefined,
  onPointerDown: () => {},
  onPointerMove: () => {},
  onPointerUp: () => {},
  onPointerCancel: () => {},
  onLostPointerCapture: () => {},
};

function makeSnapshot(tabId: string, url: string): PreviewSessionSnapshot {
  return {
    threadId: ref.threadId,
    tabId,
    navStatus: { _tag: "Loading", url, title: "" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-10-30T12:00:00.000Z",
  };
}

function thread() {
  return selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
}

function setupPanel() {
  resetPreviewStateForTests();
  useRightPanelStore.setState({
    byThreadKey: {
      [scopedThreadKey(ref)]: {
        isOpen: true,
        activeSurfaceId: "file:a.ts",
        surfaces: [file("a.ts"), file("b.ts")],
        split: { rightIds: ["file:b.ts"], otherShownId: "file:b.ts", ratio: 0.5 },
      },
    },
    threadPanelVisibilityByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
  });
}

function Harness(props: {
  readonly openExternalLinkInPreview: (
    url: string,
    onOpened: () => void,
    signal?: AbortSignal,
  ) => Promise<AtomCommandResult<void, unknown>>;
}) {
  const state = useRightPanelStore((store) => selectThreadRightPanelState(store.byThreadKey, ref));
  const store = () => useRightPanelStore.getState();
  const anchorLink = chatAnchorPanelLinks({
    threadRef: ref,
    canOperatePreview: true,
    issueTrackers: undefined,
    openChangeRequestLink: () => false,
    openIssueLink: () => false,
    openExternalLinkInPreview: props.openExternalLinkInPreview,
  });
  const noop = () => {};
  return (
    <div className="flex h-[480px] w-[1200px] items-start gap-6 p-4">
      <a
        href="https://example.com/slow"
        onDragStart={(event) =>
          startPanelLinkDrag(event, anchorLink("https://example.com/slow", ""))
        }
      >
        Slow link
      </a>
      <div className="flex h-[440px] flex-1 justify-end">
        <RightPanelSplitView
          mode="inline"
          open={state.isOpen}
          maximized={false}
          inlineSize={{
            width: 600,
            handlers: NO_HANDLERS,
            setWidth: noop,
            minWidth: 360,
            maxWidth: 600,
            observeRow: () => noop,
          }}
          keybindings={[]}
          getShortcutContext={() => ({
            terminalFocus: false,
            terminalOpen: false,
            previewFocus: false,
            previewOpen: false,
            isWeb: true,
            isDesktop: false,
          })}
          surfaces={state.surfaces}
          environmentId={environmentId}
          activeSurfaceId={state.activeSurfaceId}
          pendingSurfaceIds={new Set()}
          previewSessions={{}}
          desktopByTabId={{}}
          terminalLabelsById={new Map()}
          onActivate={(surface) => store().activateSurface(ref, surface.id)}
          onCloseSurface={(surface) => store().closeSurface(ref, surface.id)}
          onCloseOtherSurfaces={noop}
          onCloseSurfacesToRight={noop}
          onCloseAllSurfaces={noop}
          onCloseSelectedSurfaces={noop}
          onMoveSurfaces={noop}
          onCopyFilePath={noop}
          onAddBrowser={noop}
          onAddBrowserInProfile={noop}
          onAddTerminal={noop}
          onAddDiff={noop}
          onAddFiles={noop}
          onAddPullRequest={noop}
          onAddPullRequests={noop}
          onAddDevice={noop}
          browserAvailable
          terminalAvailable={false}
          diffAvailable={false}
          filesAvailable={false}
          pullRequestAvailable={false}
          pullRequestsAvailable={false}
          deviceAvailable={false}
          split={state.split}
          threadRef={ref}
          renderSurface={(surface) => (
            <div data-testid={`surface-${surface.id}`} className="flex-1 p-2">
              {surface.id}
            </div>
          )}
        />
      </div>
    </div>
  );
}

async function dropLinkOnRightPane(screen: { container: HTMLElement }) {
  const row = screen.container.querySelector("[data-right-panel-split-row]")!;
  const rowBox = row.getBoundingClientRect();
  const rightBox = page
    .getByRole("region", { name: "Right pane" })
    .element()
    .getBoundingClientRect();
  await userEvent.dragAndDrop(
    page.getByRole("link", { name: "Slow link" }),
    page.elementLocator(row),
    {
      targetPosition: {
        x: Math.round(rightBox.left + rightBox.width / 2 - rowBox.left),
        y: Math.round(rightBox.top + rightBox.height / 2 - rowBox.top),
      },
      steps: 10,
    },
  );
}

describe("slow web-link drop cancellation", () => {
  it("does not activate the preview tab or reopen the panel when the user acts before openPreview resolves", async () => {
    await page.viewport(1280, 800);

    // Case 1: User selects another tab before slow openPreview resolves.
    setupPanel();
    const deferred1 = Promise.withResolvers<AtomCommandResult<PreviewSessionSnapshot, never>>();
    const openPreview1 = vi.fn<OpenPreviewMutation<never>>(() => deferred1.promise);
    {
      await using screen = await render(
        <Harness
          openExternalLinkInPreview={(url, onOpened, signal) =>
            openUrlInPreview({
              threadRef: ref,
              url,
              openPreview: openPreview1,
              onOpened,
              ...(signal ? { signal } : {}),
            })
          }
        />,
        { router: false },
      );
      await dropLinkOnRightPane(screen);
      await vi.waitFor(() => expect(openPreview1).toHaveBeenCalledOnce());

      document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      useRightPanelStore.getState().activateSurface(ref, "file:b.ts");

      deferred1.resolve(
        AsyncResult.success(makeSnapshot("tab-slow-1", "https://example.com/slow")),
      );
      await deferred1.promise;
      await Promise.resolve();
      await Promise.resolve();

      expect(thread().activeSurfaceId).toBe("file:b.ts");
      expect(thread().surfaces.some((surface) => surface.id === "browser:tab-slow-1")).toBe(false);
    }

    // Case 2: User closes the right panel before slow openPreview resolves.
    setupPanel();
    const deferred2 = Promise.withResolvers<AtomCommandResult<PreviewSessionSnapshot, never>>();
    const openPreview2 = vi.fn<OpenPreviewMutation<never>>(() => deferred2.promise);
    {
      await using screen = await render(
        <Harness
          openExternalLinkInPreview={(url, onOpened, signal) =>
            openUrlInPreview({
              threadRef: ref,
              url,
              openPreview: openPreview2,
              onOpened,
              ...(signal ? { signal } : {}),
            })
          }
        />,
        { router: false },
      );
      await dropLinkOnRightPane(screen);
      await vi.waitFor(() => expect(openPreview2).toHaveBeenCalledOnce());

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      useRightPanelStore.getState().close(ref);

      deferred2.resolve(
        AsyncResult.success(makeSnapshot("tab-slow-2", "https://example.com/slow")),
      );
      await deferred2.promise;
      await Promise.resolve();
      await Promise.resolve();

      expect(thread().isOpen).toBe(false);
      expect(thread().surfaces.some((surface) => surface.id === "browser:tab-slow-2")).toBe(false);
    }

    // Case 3: Uncancelled drop activates and places the preview tab in the dropped pane.
    setupPanel();
    const deferred3 = Promise.withResolvers<AtomCommandResult<PreviewSessionSnapshot, never>>();
    const openPreview3 = vi.fn<OpenPreviewMutation<never>>(() => deferred3.promise);
    {
      await using screen = await render(
        <Harness
          openExternalLinkInPreview={(url, onOpened, signal) =>
            openUrlInPreview({
              threadRef: ref,
              url,
              openPreview: openPreview3,
              onOpened,
              ...(signal ? { signal } : {}),
            })
          }
        />,
        { router: false },
      );
      await dropLinkOnRightPane(screen);
      await vi.waitFor(() => expect(openPreview3).toHaveBeenCalledOnce());

      deferred3.resolve(AsyncResult.success(makeSnapshot("tab-ok", "https://example.com/slow")));
      await vi.waitFor(() => {
        expect(thread().activeSurfaceId).toBe("browser:tab-ok");
        expect(thread().split?.rightIds).toEqual(["file:b.ts", "browser:tab-ok"]);
      });
    }
  });
});
