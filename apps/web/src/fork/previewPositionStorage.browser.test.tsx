import { DEFAULT_THEMES, preloadHighlighter } from "@pierre/diffs";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import appCss from "~/index.css?inline";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  assetUrl: null as {
    readonly _tag: "Success";
    readonly url: string;
    readonly expiresAt: number;
    readonly waiting: false;
  } | null,
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: (() => AsyncResult.success(undefined)) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => vi.fn()) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
  useRenderedAppearance: () => "dark",
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => vi.fn(async () => null),
  useAssetUrlState: () => (state.assetUrl ?? { _tag: "Loading" }) as never,
}));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  usePreviewAvailable: () => true,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://environment.test",
}));
vi.mock(import("~/components/files/FileBreadcrumbs"), () => ({ FileBreadcrumbs: () => <></> }));
vi.mock(import("~/components/files/FileBrowserPanel"), () => ({
  default: () => <div role="tree" />,
}));
vi.mock(import("~/components/DiffWorkerPoolProvider"), () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock(import("~/components/files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: () => ({
    data: state.file,
    error: null,
    isPending: false,
    readError: null,
    isNotFile: false,
    isFile: true,
    changedOnDisk: false,
    isOverwriting: false,
    refresh: vi.fn(),
  }),
  getOptimisticProjectFileQueryData: () => null,
  getUnsavedProjectFileQueryData: () => null,
  setProjectFileQueryData: vi.fn(),
  confirmProjectFileQueryData: () => true,
}));

import FilePreviewPanel from "~/components/files/FilePreviewPanel";
import { previewPositionKey } from "~/components/files/previewPosition";
import { flushAllPersistedPreviewPositions } from "./previewPositionStorage";

const environmentId = EnvironmentId.make("preview-position-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread-reveal-reload") };

function setup() {
  const explorerKey = "t3code.fileExplorerOpen";
  const previousExplorer = localStorage.getItem(explorerKey);
  localStorage.setItem(explorerKey, "false");
  localStorage.removeItem("t3code:fork:preview-positions:v1:code");
  state.file = null;
  state.assetUrl = null;
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return {
    [Symbol.dispose]() {
      style.remove();
      localStorage.removeItem("t3code:fork:preview-positions:v1:code");
      if (previousExplorer == null) localStorage.removeItem(explorerKey);
      else localStorage.setItem(explorerKey, previousExplorer);
    },
  };
}

function renderPanel(relativePath: string, reveal: { line: number; requestId: number } | null) {
  return (
    <div style={{ height: 400, width: 600, display: "flex", flexDirection: "column" }}>
      <FilePreviewPanel
        environmentId={environmentId}
        cwd="/workspace"
        projectName="Project"
        relativePath={relativePath}
        threadRef={threadRef}
        composerDraftTarget={threadRef}
        keybindings={[]}
        availableEditors={[]}
        openInShortcutEnabled={false}
        revealLine={reveal?.line ?? null}
        revealRequestId={reveal?.requestId ?? 0}
        onOpenFile={vi.fn()}
        onNavigateFolder={vi.fn()}
        folderTrail={undefined}
        onPendingChange={vi.fn()}
        selectedFilePending={false}
        workspaceMutationId={null}
      />
    </div>
  );
}

describe("code preview persisted line-link reveal behavior", () => {
  it("restores scrolled offset instead of replaying a persisted line-link reveal on remount, while still honoring newer reveal requests", async () => {
    using _env = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const relativePath = "src/reveal-reload.ts";
    const contents = Array.from({ length: 500 }, (_, i) => `const line${i + 1} = ${i + 1};`).join(
      "\n",
    );
    state.file = { relativePath, contents, byteLength: contents.length, truncated: false };

    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    const revealedRow = (line: number) =>
      document.querySelector("diffs-container")?.shadowRoot?.querySelector(`[data-line="${line}"]`);

    // Initial visit via line link to line 40
    let revealedTop = 0;
    {
      await using _screen = await render(renderPanel(relativePath, { line: 40, requestId: 1 }));
      await vi.waitFor(() => {
        const el = revealedRow(40);
        expect(el?.hasAttribute("data-file-link-reveal")).toBe(true);
        expect(scroller()?.scrollTop).toBeGreaterThan(0);
      });
      revealedTop = scroller()!.scrollTop;

      // Cancel the reveal guard with a pointer interaction and scroll far below line 40
      scroller()!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      scroller()!.scrollTop = 4200;
      await vi.waitFor(() => {
        flushAllPersistedPreviewPositions();
        expect(localStorage.getItem("t3code:fork:preview-positions:v1:code")).toContain("4200");
      });
    }

    // Remount with the same persisted revealLine/revealRequestId (simulating a reload)
    await using screen = await render(renderPanel(relativePath, { line: 40, requestId: 1 }));
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
    expect(Math.abs(4200 - revealedTop)).toBeGreaterThan(500);

    // A fresh line-link click with a higher requestId still jumps to the new target line
    await screen.rerender(renderPanel(relativePath, { line: 120, requestId: 2 }));
    await vi.waitFor(() => {
      const target = revealedRow(120);
      expect(target?.hasAttribute("data-file-link-reveal")).toBe(true);
      const box = target!.getBoundingClientRect();
      const viewport = scroller()!.getBoundingClientRect();
      expect(box.top).toBeGreaterThanOrEqual(viewport.top);
      expect(box.bottom).toBeLessThanOrEqual(viewport.bottom);
    });
  });

  it("does not overwrite a newer cross-tab code scroll offset when an idle tab fires pagehide", async () => {
    using _env = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const relativePath = "src/idle-pagehide.ts";
    const contents = Array.from({ length: 500 }, (_, i) => `const row${i + 1} = ${i + 1};`).join(
      "\n",
    );
    state.file = { relativePath, contents, byteLength: contents.length, truncated: false };

    const storageKey = "t3code:fork:preview-positions:v1:code";
    const positionKey = previewPositionKey(
      environmentId,
      threadRef.threadId,
      "/workspace",
      relativePath,
    );
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    let clock = 1_700_000_000_000;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => clock);

    await using _screen = await render(renderPanel(relativePath, null));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(2000));
    expect(scroller()?.scrollTop).toBe(0);

    // Another tab saves a newer scroll position for the same file while this tab sits idle
    clock += 5_000;
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        v: 1,
        entries: [{ k: positionKey, v: 1850, t: clock }],
      }),
    );

    // Closing the idle tab later fires pagehide
    clock += 5_000;
    window.dispatchEvent(new Event("pagehide"));

    const raw = localStorage.getItem(storageKey);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as {
      entries: Array<{ k: string; v: number | { scrollTop: number }; t: number }>;
    };
    const entry = parsed.entries.find((item) => item.k === positionKey);
    const savedScrollTop = typeof entry?.v === "number" ? entry.v : entry?.v?.scrollTop;
    expect(savedScrollTop).toBe(1850);
  });

  it("does not overwrite a newer cross-tab scroll offset when an idle tab opened via a line link fires pagehide or unmounts", async () => {
    using _env = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const relativePath = "src/idle-reveal-pagehide.ts";
    const contents = Array.from({ length: 500 }, (_, i) => `const entry${i + 1} = ${i + 1};`).join(
      "\n",
    );
    state.file = { relativePath, contents, byteLength: contents.length, truncated: false };

    const storageKey = "t3code:fork:preview-positions:v1:code";
    const positionKey = previewPositionKey(
      environmentId,
      threadRef.threadId,
      "/workspace",
      relativePath,
    );
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    const revealedRow = (line: number) =>
      document.querySelector("diffs-container")?.shadowRoot?.querySelector(`[data-line="${line}"]`);

    let clock = 1_700_000_100_000;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => clock);

    localStorage.setItem(
      storageKey,
      JSON.stringify({
        v: 1,
        entries: [{ k: positionKey, v: { scrollTop: 3200, handledRevealKey: "2:120" }, t: clock }],
      }),
    );

    const newerTimestamp = clock + 5_000;
    {
      await using _screen = await render(renderPanel(relativePath, { line: 40, requestId: 3 }));
      await vi.waitFor(() => {
        expect(revealedRow(40)?.hasAttribute("data-file-link-reveal")).toBe(true);
        expect(scroller()?.scrollTop).toBeGreaterThan(0);
        flushAllPersistedPreviewPositions();
        const saved = JSON.parse(localStorage.getItem(storageKey)!);
        expect(saved.entries[0].v.scrollTop ?? saved.entries[0].v).toBe(scroller()?.scrollTop);
      });
      // End the reveal guard without scrolling (e.g. clicking into the pane while leaving scroll idle).
      scroller()!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));

      // Another tab saves a newer scroll position while this line-link tab sits idle.
      clock = newerTimestamp;
      localStorage.setItem(
        storageKey,
        JSON.stringify({
          v: 1,
          entries: [
            { k: positionKey, v: { scrollTop: 3800, handledRevealKey: "2:120" }, t: clock },
          ],
        }),
      );

      // Closing the idle tab fires pagehide, followed by unmount.
      clock += 5_000;
      window.dispatchEvent(new Event("pagehide"));
    }

    const raw = localStorage.getItem(storageKey);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as {
      entries: Array<{ k: string; v: number | { scrollTop: number }; t: number }>;
    };
    const entry = parsed.entries.find((item) => item.k === positionKey);
    const savedScrollTop = typeof entry?.v === "number" ? entry.v : entry?.v?.scrollTop;
    expect(savedScrollTop).toBe(3800);
    expect(entry?.t).toBe(newerTimestamp);
  });

  it("restores saved scroll offset for a streamed log after the rest of the text arrives past 30 frames", async () => {
    using _env = setup();
    const relativePath = "logs/streamed.log";
    const lines = Array.from({ length: 500 }, (_, i) => `log line ${i + 1}`);
    const prefix = `${lines.slice(0, 60).join("\n")}\n`;
    const fullText = lines.join("\n");
    const encoder = new TextEncoder();
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    // First visit: scroll down to 4200 and unmount so the reading position is saved.
    state.file = {
      relativePath,
      contents: fullText,
      byteLength: encoder.encode(fullText).length,
      truncated: false,
    };
    {
      await using _first = await render(renderPanel(relativePath, null));
      await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
      scroller()!.scrollTop = 4200;
      await vi.waitFor(() => {
        flushAllPersistedPreviewPositions();
        const saved = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
          .filter((key): key is string =>
            Boolean(key?.startsWith("t3code:fork:preview-positions:v1:code")),
          )
          .map((key) => localStorage.getItem(key) ?? "")
          .join("\n");
        expect(saved).toContain("4200");
      });
    }

    // Reopen as a streamed large log whose initial prefix is shorter than 4200px.
    state.file = {
      relativePath,
      contents: prefix,
      byteLength: encoder.encode(fullText).length,
      truncated: true,
    };
    const streamUrl = "http://stream.test/streamed.log";
    state.assetUrl = {
      _tag: "Success",
      url: streamUrl,
      expiresAt: 1_800_000_000_000,
      waiting: false,
    };

    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const originalFetch = globalThis.fetch.bind(globalThis);
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(streamUrl)) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(encoder.encode(prefix));
          },
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      }
      return originalFetch(input, init);
    });

    let completedFrames = 0;
    const originalRaf = window.requestAnimationFrame.bind(window);
    using _raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) =>
      originalRaf((timestamp) => {
        cb(timestamp);
        completedFrames += 1;
      }),
    );

    await using _screen = await render(renderPanel(relativePath, null));
    await vi.waitFor(() => {
      expect(scroller()?.scrollHeight).toBeGreaterThan(400);
      expect(streamController).not.toBeNull();
      expect(completedFrames).toBeGreaterThanOrEqual(32);
    });
    expect(scroller()?.scrollTop).toBe(0);

    // Deliver the rest of the streamed log and verify the saved offset is restored.
    streamController!.enqueue(encoder.encode(lines.slice(60).join("\n")));
    streamController!.close();

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200), { timeout: 5000 });
  });
});
