import { DEFAULT_THEMES, preloadHighlighter } from "@pierre/diffs";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ReactNode, RefObject } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import appCss from "~/index.css?inline";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  assetUrl: null as unknown,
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
import {
  flushAllPersistedPreviewPositions,
  restoreCodeScroll,
  saveCodeScrollBeforeClose,
} from "./previewPositionStorage";

const environmentId = EnvironmentId.make("preview-position-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread-reveal-reload") };

const codeEntryKey = (path: string) =>
  `t3code:fork:preview-positions:v1:code:${previewPositionKey(environmentId, threadRef.threadId, "/workspace", path)}`;

type StoredCodeValue =
  | number
  | { scrollTop: number; handledRevealKey?: string | null }
  | { line: number | null; offset: number }
  | { position: { line: number | null; offset: number } | null; handledRevealKey?: string | null };

const readSavedCodeEntry = (path: string) => {
  const { v, t } = JSON.parse(localStorage.getItem(codeEntryKey(path))!) as {
    v: StoredCodeValue;
    t: number;
  };
  if (typeof v === "number") return { scrollTop: v, position: { line: null, offset: v }, t };
  if ("scrollTop" in v) {
    return { scrollTop: v.scrollTop, position: { line: null, offset: v.scrollTop }, t };
  }
  const position = "position" in v ? v.position : v;
  return { scrollTop: position?.line === null ? position.offset : undefined, position, t };
};

const clearCodePositions = () => {
  Object.keys(localStorage)
    .filter((k) => k.startsWith("t3code:fork:preview-positions:v1:code"))
    .forEach((k) => localStorage.removeItem(k));
};

function setup() {
  const explorerKey = "t3code.fileExplorerOpen";
  const previousExplorer = localStorage.getItem(explorerKey);
  localStorage.setItem(explorerKey, "false");
  clearCodePositions();
  state.file = null;
  state.assetUrl = null;
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return {
    [Symbol.dispose]() {
      style.remove();
      clearCodePositions();
      if (previousExplorer == null) localStorage.removeItem(explorerKey);
      else localStorage.setItem(explorerKey, previousExplorer);
    },
  };
}

const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
const revealedRow = (line: number) =>
  document.querySelector("diffs-container")?.shadowRoot?.querySelector(`[data-line="${line}"]`);

async function prepareCodeFile(relativePath: string, prefix: string) {
  await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
  const contents = Array.from(
    { length: 500 },
    (_, i) => `const ${prefix}${i + 1} = ${i + 1};`,
  ).join("\n");
  state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
}

function renderPanel(
  relativePath: string,
  reveal: { line: number | null; requestId: number } | null,
  savePosition?: RefObject<(() => void) | null>,
  height = 400,
) {
  return (
    <div style={{ height, width: 600, display: "flex", flexDirection: "column" }}>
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
        {...(savePosition ? { savePosition } : {})}
      />
    </div>
  );
}

describe("code preview persisted line-link reveal behavior", () => {
  it("restores scrolled offset instead of replaying a persisted line-link reveal on remount, while still honoring newer reveal requests", async () => {
    using _env = setup();
    const relativePath = "src/reveal-reload.ts";
    await prepareCodeFile(relativePath, "line");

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

      scroller()!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      scroller()!.scrollTop = 4200;
      await vi.waitFor(() => {
        flushAllPersistedPreviewPositions();
        const pos = readSavedCodeEntry(relativePath).position;
        expect(pos !== null && (pos.line === null ? pos.offset === 4200 : pos.line > 100)).toBe(
          true,
        );
      });
    }

    // Remount with the same persisted revealLine/revealRequestId (simulating a reload)
    await using screen = await render(renderPanel(relativePath, { line: 40, requestId: 1 }));
    await vi.waitFor(() =>
      expect(Math.abs((scroller()?.scrollTop ?? 0) - 4200)).toBeLessThanOrEqual(2),
    );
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

  it("does not overwrite a newer cross-tab code scroll offset when an idle tab fires pagehide or unmounts", async () => {
    using _env = setup();
    const relativePath = "src/idle-pagehide.ts";
    await prepareCodeFile(relativePath, "row");
    const entryKey = codeEntryKey(relativePath);

    let clock = 1_700_000_000_000;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => clock);

    {
      await using _screen = await render(renderPanel(relativePath, null));
      await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(2000));
      expect(scroller()?.scrollTop).toBe(0);

      // Another tab saves a newer scroll position for the same file while this tab sits idle
      clock += 5_000;
      localStorage.setItem(entryKey, JSON.stringify({ v: 1850, t: clock }));

      // Closing the idle tab later fires pagehide, followed by unmount
      clock += 5_000;
      window.dispatchEvent(new Event("pagehide"));
    }

    flushAllPersistedPreviewPositions();
    expect(readSavedCodeEntry(relativePath).scrollTop).toBe(1850);
  });

  it("does not overwrite a newer cross-tab scroll offset when an idle tab opened via a line link fires pagehide or unmounts", async () => {
    using _env = setup();
    const relativePath = "src/idle-reveal-pagehide.ts";
    await prepareCodeFile(relativePath, "entry");
    const entryKey = codeEntryKey(relativePath);

    let clock = 1_700_000_100_000;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => clock);

    localStorage.setItem(
      entryKey,
      JSON.stringify({ v: { scrollTop: 3200, handledRevealKey: "2:120" }, t: clock }),
    );

    const newerTimestamp = clock + 5_000;
    {
      await using _screen = await render(renderPanel(relativePath, { line: 40, requestId: 3 }));
      await vi.waitFor(() => {
        expect(revealedRow(40)?.hasAttribute("data-file-link-reveal")).toBe(true);
        expect(scroller()?.scrollTop).toBeGreaterThan(0);
        flushAllPersistedPreviewPositions();
        const saved = readSavedCodeEntry(relativePath);
        expect(saved.position).not.toBeNull();
        expect(saved.scrollTop).not.toBe(3200);
      });
      // End the reveal guard without scrolling (e.g. clicking into the pane while leaving scroll idle).
      scroller()!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));

      // Another tab saves a newer scroll position while this line-link tab sits idle.
      clock = newerTimestamp;
      localStorage.setItem(
        entryKey,
        JSON.stringify({ v: { scrollTop: 3800, handledRevealKey: "2:120" }, t: clock }),
      );

      // Closing the idle tab fires pagehide, followed by unmount.
      clock += 5_000;
      window.dispatchEvent(new Event("pagehide"));
    }

    flushAllPersistedPreviewPositions();
    expect(readSavedCodeEntry(relativePath)).toEqual({
      scrollTop: 3800,
      position: { line: null, offset: 3800 },
      t: newerTimestamp,
    });
  });

  it("keeps and restores saved scroll offset for a streamed log closed or completed past 30 frames", async () => {
    using _env = setup();
    const relativePath = "logs/streamed.log";
    const lines = Array.from({ length: 500 }, (_, i) => `log line ${i + 1}`);
    const prefix = `${lines.slice(0, 60).join("\n")}\n`;
    const fullText = lines.join("\n");
    const encoder = new TextEncoder();

    state.file = {
      relativePath,
      contents: fullText,
      byteLength: fullText.length,
      truncated: false,
    };
    {
      await using _first = await render(renderPanel(relativePath, null));
      await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
      scroller()!.scrollTop = 4200;
      await vi.waitFor(() => {
        flushAllPersistedPreviewPositions();
        expect(readSavedCodeEntry(relativePath).position).not.toBeNull();
      });
    }
    flushAllPersistedPreviewPositions();
    const savedPosition = readSavedCodeEntry(relativePath).position;
    expect(savedPosition).not.toBeNull();

    const streamUrl = "http://stream.test/streamed.log";
    state.file = { relativePath, contents: prefix, byteLength: fullText.length, truncated: true };
    state.assetUrl = {
      _tag: "Success",
      url: streamUrl,
      expiresAt: 1_800_000_000_000,
      waiting: false,
    };

    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const origFetch = globalThis.fetch.bind(globalThis);
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(streamUrl)) return origFetch(input, init);
      const stream = new ReadableStream<Uint8Array>({
        start: (c) => ((controller = c), c.enqueue(encoder.encode(prefix))),
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    });

    let frames = 0;
    const origRaf = window.requestAnimationFrame.bind(window);
    using _raf = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => origRaf((ts) => (cb(ts), (frames += 1))));

    {
      await using _incomplete = await render(renderPanel(relativePath, null));
      await vi.waitFor(() => {
        expect(scroller()?.scrollHeight).toBeGreaterThan(400);
        expect(controller).not.toBeNull();
        expect(frames).toBeGreaterThanOrEqual(31);
      });
      expect(scroller()?.scrollTop).toBe(0);
    }
    flushAllPersistedPreviewPositions();
    expect(readSavedCodeEntry(relativePath).position).toEqual(savedPosition);

    frames = 0;
    await using _screen = await render(renderPanel(relativePath, null));
    await vi.waitFor(() => {
      expect(scroller()?.scrollHeight).toBeGreaterThan(400);
      expect(frames).toBeGreaterThanOrEqual(31);
    });
    expect(scroller()?.scrollTop).toBe(0);

    controller!.enqueue(encoder.encode(lines.slice(60).join("\n")));
    controller!.close();
    await vi.waitFor(
      () => expect(Math.abs((scroller()?.scrollTop ?? 0) - 4200)).toBeLessThanOrEqual(24),
      {
        timeout: 5000,
      },
    );
  });

  it("retries restoring a streamed file when the saved line arrives with too few trailing lines to avoid scroll clamping", async () => {
    using _env = setup();
    const relativePath = "logs/streamed-clamped.log";
    const lines = Array.from({ length: 500 }, (_, i) => `log line ${i + 1}`);
    const fullText = lines.join("\n");
    const encoder = new TextEncoder();
    const savedLine = 210;
    const partialLineCount = savedLine + 2;
    const prefix = `${lines.slice(0, partialLineCount).join("\n")}\n`;

    saveCodeScrollBeforeClose(
      previewPositionKey(environmentId, threadRef.threadId, "/workspace", relativePath),
      { line: savedLine, offset: 4 },
      null,
      0,
    );

    const streamUrl = "http://stream.test/streamed-clamped.log";
    state.file = { relativePath, contents: prefix, byteLength: fullText.length, truncated: true };
    state.assetUrl = {
      _tag: "Success",
      url: streamUrl,
      expiresAt: 1_800_000_000_000,
      waiting: false,
    };

    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const origFetch = globalThis.fetch.bind(globalThis);
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(streamUrl)) return origFetch(input, init);
      const stream = new ReadableStream<Uint8Array>({
        start: (c) => ((controller = c), c.enqueue(encoder.encode(prefix))),
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    });

    await using _screen = await render(renderPanel(relativePath, null));
    await vi.waitFor(() => {
      expect(controller).not.toBeNull();
      expect(scroller()?.scrollTop).toBeGreaterThan(0);
      expect(scroller()?.style.opacity).toBe("");
      const row = revealedRow(savedLine);
      expect(row).not.toBeNull();
      const distance = row!.getBoundingClientRect().top - scroller()!.getBoundingClientRect().top;
      expect(distance).toBeGreaterThan(100);
    });

    controller!.enqueue(encoder.encode(lines.slice(partialLineCount).join("\n")));
    controller!.close();
    await vi.waitFor(
      () => {
        const row = revealedRow(savedLine);
        expect(row).not.toBeNull();
        const distance = row!.getBoundingClientRect().top - scroller()!.getBoundingClientRect().top;
        expect(Math.abs(distance + 4)).toBeLessThanOrEqual(24);
      },
      {
        timeout: 5000,
      },
    );
  });

  it("preserves the saved position when a dialog closes and resets scrollTop while a clamped restore is deferred", async () => {
    using _env = setup();
    const relativePath = "logs/streamed-dialog-close.log";
    const lines = Array.from({ length: 500 }, (_, i) => `log line ${i + 1}`);
    const fullText = lines.join("\n");
    const encoder = new TextEncoder();
    const savedLine = 210;
    const partialLineCount = savedLine + 2;
    const prefix = `${lines.slice(0, partialLineCount).join("\n")}\n`;

    saveCodeScrollBeforeClose(
      previewPositionKey(environmentId, threadRef.threadId, "/workspace", relativePath),
      { line: savedLine, offset: 17 },
      null,
      0,
    );

    const streamUrl = "http://stream.test/streamed-dialog-close.log";
    state.file = { relativePath, contents: prefix, byteLength: fullText.length, truncated: true };
    state.assetUrl = {
      _tag: "Success",
      url: streamUrl,
      expiresAt: 1_800_000_000_000,
      waiting: false,
    };

    const origFetch = globalThis.fetch.bind(globalThis);
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(streamUrl)) return origFetch(input, init);
      const stream = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(encoder.encode(prefix)),
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    });

    const savePosition: RefObject<(() => void) | null> = { current: null };
    const positionKey = previewPositionKey(
      environmentId,
      threadRef.threadId,
      "/workspace",
      relativePath,
    );
    {
      await using _screen = await render(
        renderPanel(relativePath, { line: null, requestId: 5 }, savePosition),
      );
      await vi.waitFor(() => {
        expect(savePosition.current).not.toBeNull();
        expect(scroller()?.scrollTop).toBeGreaterThan(0);
        expect(scroller()?.style.opacity).toBe("");
        expect(revealedRow(savedLine)).not.toBeNull();
      });
      savePosition.current?.();
      expect(restoreCodeScroll(positionKey, null, 5)).toEqual({
        handledRequestId: 5,
        latestRequestId: 5,
        position: { line: savedLine, offset: 17 },
      });
      scroller()!.scrollTop = 0;
    }

    flushAllPersistedPreviewPositions();
    expect(readSavedCodeEntry(relativePath).position).toEqual({ line: savedLine, offset: 17 });
  });

  it("keeps and completes a deferred streamed restore after increasing preview height clamps scrollTop", async () => {
    using _env = setup();
    const relativePath = "logs/streamed-height-grow.log";
    const lines = Array.from({ length: 500 }, (_, i) => `log line ${i + 1}`);
    const fullText = lines.join("\n");
    const encoder = new TextEncoder();
    const savedLine = 210;
    const partialLineCount = savedLine + 2;
    const prefix = `${lines.slice(0, partialLineCount).join("\n")}\n`;

    saveCodeScrollBeforeClose(
      previewPositionKey(environmentId, threadRef.threadId, "/workspace", relativePath),
      { line: savedLine, offset: 4 },
      null,
      0,
    );

    const streamUrl = "http://stream.test/streamed-height-grow.log";
    state.file = { relativePath, contents: prefix, byteLength: fullText.length, truncated: true };
    state.assetUrl = {
      _tag: "Success",
      url: streamUrl,
      expiresAt: 1_800_000_000_000,
      waiting: false,
    };

    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const origFetch = globalThis.fetch.bind(globalThis);
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(streamUrl)) return origFetch(input, init);
      const stream = new ReadableStream<Uint8Array>({
        start: (c) => ((controller = c), c.enqueue(encoder.encode(prefix))),
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    });

    await using screen = await render(renderPanel(relativePath, null, undefined, 400));
    await vi.waitFor(() => {
      expect(controller).not.toBeNull();
      expect(scroller()?.scrollTop).toBeGreaterThan(0);
      expect(scroller()?.style.opacity).toBe("");
      expect(revealedRow(savedLine)).not.toBeNull();
    });
    let previousTop = scroller()!.scrollTop;
    for (const height of [480, 540, 600]) {
      await screen.rerender(renderPanel(relativePath, null, undefined, height));
      await vi.waitFor(() => {
        expect(scroller()!.scrollTop).toBeLessThan(previousTop);
      });
      previousTop = scroller()!.scrollTop;
      expect(scroller()!.style.opacity).toBe("");
      flushAllPersistedPreviewPositions();
      expect(readSavedCodeEntry(relativePath).position).toEqual({ line: savedLine, offset: 4 });
    }

    controller!.enqueue(encoder.encode(lines.slice(partialLineCount).join("\n")));
    controller!.close();
    await vi.waitFor(
      () => {
        const row = revealedRow(savedLine);
        expect(row).not.toBeNull();
        const distance = row!.getBoundingClientRect().top - scroller()!.getBoundingClientRect().top;
        expect(Math.abs(distance + 4)).toBeLessThanOrEqual(24);
      },
      {
        timeout: 5000,
      },
    );
  });

  it("retries a clamped deferred streamed restore when reducing preview height makes the saved line reachable", async () => {
    using _env = setup();
    const relativePath = "logs/streamed-height-shrink.log";
    const lines = Array.from({ length: 500 }, (_, i) => `log line ${i + 1}`);
    const fullText = lines.join("\n");
    const encoder = new TextEncoder();
    const savedLine = 210;
    const partialLineCount = savedLine + 12;
    const prefix = `${lines.slice(0, partialLineCount).join("\n")}\n`;

    saveCodeScrollBeforeClose(
      previewPositionKey(environmentId, threadRef.threadId, "/workspace", relativePath),
      { line: savedLine, offset: 4 },
      null,
      0,
    );

    const streamUrl = "http://stream.test/streamed-height-shrink.log";
    state.file = { relativePath, contents: prefix, byteLength: fullText.length, truncated: true };
    state.assetUrl = {
      _tag: "Success",
      url: streamUrl,
      expiresAt: 1_800_000_000_000,
      waiting: false,
    };

    const origFetch = globalThis.fetch.bind(globalThis);
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(streamUrl)) return origFetch(input, init);
      const stream = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(encoder.encode(prefix)),
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    });

    await using screen = await render(renderPanel(relativePath, null, undefined, 500));
    await vi.waitFor(() => {
      expect(scroller()?.scrollTop).toBeGreaterThan(0);
      expect(scroller()?.style.opacity).toBe("");
      const row = revealedRow(savedLine);
      expect(row).not.toBeNull();
      const distance = row!.getBoundingClientRect().top - scroller()!.getBoundingClientRect().top;
      expect(distance).toBeGreaterThan(150);
    });

    const wrapper = screen.container.firstElementChild as HTMLElement;
    let previousTop = scroller()!.scrollTop;
    for (const height of [420, 340, 260]) {
      wrapper.style.height = `${height}px`;
      await vi.waitFor(
        () => {
          expect(scroller()?.style.opacity).toBe("");
          expect(scroller()!.scrollTop).toBeGreaterThan(previousTop);
          const row = revealedRow(savedLine);
          expect(row).not.toBeNull();
          const viewport = scroller()!.getBoundingClientRect();
          const box = row!.getBoundingClientRect();
          expect(box.bottom).toBeGreaterThan(viewport.top);
          expect(box.top).toBeLessThan(viewport.bottom);
        },
        {
          timeout: 5000,
        },
      );
      previousTop = scroller()!.scrollTop;
    }

    wrapper.style.height = "180px";
    await vi.waitFor(
      () => {
        expect(scroller()?.style.opacity).toBe("");
        const row = revealedRow(savedLine);
        expect(row).not.toBeNull();
        const distance = row!.getBoundingClientRect().top - scroller()!.getBoundingClientRect().top;
        expect(Math.abs(distance + 4)).toBeLessThanOrEqual(24);
      },
      {
        timeout: 5000,
      },
    );
  });

  it("does not overwrite a newer cross-tab position when closing a dialog while a restore is deferred", async () => {
    using _env = setup();
    const relativePath = "logs/streamed-dialog-close-cross-tab.log";
    const lines = Array.from({ length: 500 }, (_, i) => `log line ${i + 1}`);
    const fullText = lines.join("\n");
    const encoder = new TextEncoder();
    const savedLine = 210;
    const partialLineCount = savedLine + 2;
    const prefix = `${lines.slice(0, partialLineCount).join("\n")}\n`;
    const entryKey = codeEntryKey(relativePath);

    let clock = 1_700_000_200_000;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => clock);

    const positionKey = previewPositionKey(
      environmentId,
      threadRef.threadId,
      "/workspace",
      relativePath,
    );
    saveCodeScrollBeforeClose(positionKey, { line: savedLine, offset: 17 }, null, 0);
    flushAllPersistedPreviewPositions();

    const streamUrl = "http://stream.test/streamed-dialog-close-cross-tab.log";
    state.file = { relativePath, contents: prefix, byteLength: fullText.length, truncated: true };
    state.assetUrl = {
      _tag: "Success",
      url: streamUrl,
      expiresAt: 1_800_000_000_000,
      waiting: false,
    };

    const origFetch = globalThis.fetch.bind(globalThis);
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(streamUrl)) return origFetch(input, init);
      const stream = new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(encoder.encode(prefix)),
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    });

    const savePosition: RefObject<(() => void) | null> = { current: null };
    const newerTimestamp = clock + 5_000;
    {
      await using _screen = await render(
        renderPanel(relativePath, { line: null, requestId: 5 }, savePosition),
      );
      await vi.waitFor(() => {
        expect(savePosition.current).not.toBeNull();
        expect(scroller()?.scrollTop).toBeGreaterThan(0);
        expect(scroller()?.style.opacity).toBe("");
        expect(revealedRow(savedLine)).not.toBeNull();
      });

      clock = newerTimestamp;
      localStorage.setItem(
        entryKey,
        JSON.stringify({ v: { line: 420, offset: 9 }, t: newerTimestamp }),
      );

      clock += 5_000;
      savePosition.current?.();
      expect(restoreCodeScroll(positionKey, null, 5)).toEqual({
        handledRequestId: 5,
        latestRequestId: 5,
        position: { line: savedLine, offset: 17 },
      });
      scroller()!.scrollTop = 0;
    }

    flushAllPersistedPreviewPositions();
    expect(readSavedCodeEntry(relativePath)).toEqual({
      scrollTop: undefined,
      position: { line: 420, offset: 9 },
      t: newerTimestamp,
    });
  });
});
