import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewStreamInput } from "@t3tools/client-runtime/preview/server-browser-stream";
import type {
  MirrorAddOp,
  MirrorOps,
  MirrorSnapshotMeta,
} from "@t3tools/contracts/fork/previewDomMirror";
import {
  collectorMain,
  parseCollectorEnvelope,
  type CollectorHandle,
} from "@t3tools/shared/fork/previewDomMirror/collector";
import { createElement, useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import type { MirrorClientEvents, MirrorClientTarget } from "./mirrorClient";
import { buildMirrorSrcdoc, createMirrorDocument } from "./mirrorDocument";
import { bindMirrorInput } from "./mirrorInput";

const mirrorViewMocks = vi.hoisted(() => {
  let accessVersion = 0;
  let currentAccess: {
    readonly httpBase: string;
    readonly wsBase: string;
    readonly query: Readonly<Record<string, string>>;
    readonly credentials: boolean;
  } = {
    httpBase: "https://env.example.test/api/preview-mirror",
    wsBase: "wss://env.example.test/api/preview-mirror",
    query: {},
    credentials: false,
  };
  const accessListeners = new Set<() => void>();
  const createdClients: Array<{
    readonly target: MirrorClientTarget;
    readonly events: MirrorClientEvents;
  }> = [];

  const bumpAccess = () => {
    accessVersion += 1;
    currentAccess = {
      httpBase: "https://env.example.test/api/preview-mirror",
      wsBase: "wss://env.example.test/api/preview-mirror",
      query: { ticket: `t-${accessVersion}` },
      credentials: false,
    };
    for (const listener of accessListeners) listener();
  };

  const reset = () => {
    createdClients.length = 0;
    accessVersion = 0;
    currentAccess = {
      httpBase: "https://env.example.test/api/preview-mirror",
      wsBase: "wss://env.example.test/api/preview-mirror",
      query: {},
      credentials: false,
    };
  };

  return {
    requestResync: vi.fn<(reason: string) => void>(),
    setWantDom: vi.fn<(want: boolean) => void>(),
    stop: vi.fn<() => void>(),
    refreshAccess: vi.fn<(_envId: EnvironmentId) => void>(() => {
      bumpAccess();
    }),
    createdClients,
    getAccess: () => currentAccess,
    subscribeAccess: (listener: () => void) => {
      accessListeners.add(listener);
      return () => {
        accessListeners.delete(listener);
      };
    },
    reset,
  };
});

vi.mock("./mirrorClient", () => ({
  createMirrorClient: (target: MirrorClientTarget, events: MirrorClientEvents) => {
    mirrorViewMocks.createdClients.push({ target, events });
    return {
      setWantDom: mirrorViewMocks.setWantDom,
      requestResync: mirrorViewMocks.requestResync,
      stop: mirrorViewMocks.stop,
    };
  },
}));

vi.mock("./previewMirrorAccess", () => ({
  usePreviewMirrorAccess: (_envId: EnvironmentId, enabled: boolean) => {
    const access = useSyncExternalStore(
      mirrorViewMocks.subscribeAccess,
      mirrorViewMocks.getAccess,
      mirrorViewMocks.getAccess,
    );
    return enabled ? access : null;
  },
  refreshPreviewMirrorAccess: (envId: EnvironmentId) => {
    mirrorViewMocks.refreshAccess(envId);
  },
}));

import { usePreviewDomMirror } from "./PreviewDomMirrorView";

function createHarness() {
  const sourceFrame = document.createElement("iframe");
  const targetFrame = document.createElement("iframe");
  document.body.appendChild(sourceFrame);
  document.body.appendChild(targetFrame);

  const sourceDoc = sourceFrame.contentDocument!;
  const targetDoc = targetFrame.contentDocument!;
  const targetWin = targetFrame.contentWindow!;
  sourceDoc.open();
  sourceDoc.write("<!doctype html><html><head></head><body></body></html>");
  sourceDoc.close();
  targetDoc.open();
  targetDoc.write("<!doctype html><html><head></head><body></body></html>");
  targetDoc.close();

  const focusedIds = new Set<number>();
  const mirrorDoc = createMirrorDocument({
    doc: targetDoc,
    win: targetWin,
    getAssetBase: () => "https://env.example.test/api/preview-mirror/asset/grant-1/",
    isFocusedNode: (id) => focusedIds.has(id),
  });

  const cleanup = () => {
    sourceFrame.remove();
    targetFrame.remove();
  };

  return { sourceDoc, targetDoc, mirrorDoc, focusedIds, cleanup };
}

describe("MirrorDocument security boundary & collector round-trip", () => {
  it("refuses active content, inline handlers, javascript URLs, and real iframes", () => {
    const { targetDoc, mirrorDoc, cleanup } = createHarness();
    try {
      const meta: MirrorSnapshotMeta = {
        url: "https://site.example.test/page",
        baseURI: "https://site.example.test/page",
        title: "Security Test",
        rootId: 1,
        rootAttrs: { lang: "en" },
        adoptedCss: [],
        scroll: [0, 0],
        viewport: { width: 800, height: 600 },
      };
      const adds: MirrorAddOp[] = [
        { parent: 1, before: null, node: { id: 2, t: 1, tag: "head" } },
        {
          parent: 2,
          before: null,
          node: { id: 3, t: 1, tag: "base", attrs: { href: "https://evil.example.test/" } },
        },
        {
          parent: 2,
          before: null,
          node: {
            id: 4,
            t: 1,
            tag: "meta",
            attrs: { "http-equiv": "refresh", content: "0;url=https://evil.example.test" },
          },
        },
        {
          parent: 2,
          before: null,
          node: {
            id: 5,
            t: 1,
            tag: "link",
            attrs: {
              rel: "stylesheet",
              href: "https://site.example.test/app.css",
              integrity: "sha384-bad",
              crossorigin: "anonymous",
              nonce: "n1",
            },
          },
        },
        {
          parent: 2,
          before: null,
          node: {
            id: 6,
            t: 1,
            tag: "link",
            attrs: { rel: "preload", as: "script", href: "https://site.example.test/a.js" },
          },
        },
        { parent: 1, before: null, node: { id: 7, t: 1, tag: "body" } },
        { parent: 7, before: null, node: { id: 8, t: 1, tag: "script" } },
        { parent: 8, before: null, node: { id: 9, t: 3, v: "window.__xss = 1;" } },
        {
          parent: 7,
          before: null,
          node: {
            id: 10,
            t: 1,
            tag: "a",
            attrs: {
              id: "bad-link",
              href: "javascript:alert(1)",
              onclick: "window.__xss = 2",
            },
          },
        },
        {
          parent: 7,
          before: null,
          node: {
            id: 11,
            t: 1,
            tag: "iframe",
            attrs: { src: "https://evil.example.test/embed", style: "width:300px;height:200px" },
          },
        },
        {
          parent: 7,
          before: null,
          node: {
            id: 12,
            t: 1,
            tag: "div",
            attrs: { id: "editor", contenteditable: "true" },
          },
        },
        {
          parent: 7,
          before: null,
          node: { id: 13, t: 1, tag: "object", attrs: { data: "https://evil.example.test/x" } },
        },
      ];

      const result = mirrorDoc.applySnapshot(meta, adds);
      expect(result.ok).toBe(true);

      expect(targetDoc.querySelector("script")).toBeNull();
      expect(targetDoc.querySelector("base")).toBeNull();
      expect(targetDoc.querySelector("meta[http-equiv]")).toBeNull();
      expect(targetDoc.querySelector("iframe")).toBeNull();
      expect(targetDoc.querySelector("object")).toBeNull();
      expect(targetDoc.querySelector('link[rel="preload"]')).toBeNull();

      const cssLink = targetDoc.querySelector('link[rel="stylesheet"]');
      expect(cssLink).not.toBeNull();
      expect(cssLink?.getAttribute("integrity")).toBeNull();
      expect(cssLink?.getAttribute("crossorigin")).toBeNull();
      expect(cssLink?.getAttribute("nonce")).toBeNull();
      expect(cssLink?.getAttribute("href")).toBe(
        "https://env.example.test/api/preview-mirror/asset/grant-1/?u=https%3A%2F%2Fsite.example.test%2Fapp.css",
      );

      const badLink = targetDoc.getElementById("bad-link");
      expect(badLink?.getAttribute("href")).toBe("#");
      expect(badLink?.getAttribute("onclick")).toBeNull();

      const placeholder = targetDoc.querySelector('[data-dm-placeholder="iframe"]');
      expect(placeholder?.tagName.toLowerCase()).toBe("div");

      const editor = targetDoc.getElementById("editor");
      expect(editor?.getAttribute("contenteditable")).toBeNull();
      expect(editor?.getAttribute("data-dm-rich-editor")).toBe("1");
    } finally {
      cleanup();
    }
  });

  it("purges removed subtrees recursively and guards focused field values from echo", () => {
    const { targetDoc, mirrorDoc, focusedIds, cleanup } = createHarness();
    try {
      const meta: MirrorSnapshotMeta = {
        url: "https://site.example.test/",
        baseURI: "https://site.example.test/",
        title: "Cleanup Test",
        rootId: 1,
        rootAttrs: {},
        adoptedCss: [],
        scroll: [0, 0],
        viewport: { width: 800, height: 600 },
      };
      const adds: MirrorAddOp[] = [
        { parent: 1, before: null, node: { id: 2, t: 1, tag: "body" } },
        { parent: 2, before: null, node: { id: 3, t: 1, tag: "section" } },
        { parent: 3, before: null, node: { id: 4, t: 1, tag: "div", shadowId: 5 } },
        { parent: 5, before: null, node: { id: 6, t: 1, tag: "span" } },
        { parent: 6, before: null, node: { id: 7, t: 3, v: "shadow-leaf" } },
        {
          parent: 2,
          before: null,
          node: { id: 8, t: 1, tag: "input", attrs: { id: "field" }, val: "initial" },
        },
      ];

      expect(mirrorDoc.applySnapshot(meta, adds).ok).toBe(true);
      expect(mirrorDoc.idToNode.has(4)).toBe(true);
      expect(mirrorDoc.idToNode.has(5)).toBe(true);
      expect(mirrorDoc.idToNode.has(6)).toBe(true);
      expect(mirrorDoc.idToNode.has(7)).toBe(true);

      // Focus input id=8 and simulate incoming server echo; value must not be overwritten.
      const field = targetDoc.getElementById("field") as HTMLInputElement;
      field.value = "user typing";
      focusedIds.add(8);

      const ops: MirrorOps = {
        rm: [3],
        val: [[8, { value: "stale-server-echo" }]],
      };
      expect(mirrorDoc.applyOps(ops).ok).toBe(true);

      expect(mirrorDoc.idToNode.has(3)).toBe(false);
      expect(mirrorDoc.idToNode.has(4)).toBe(false);
      expect(mirrorDoc.idToNode.has(5)).toBe(false);
      expect(mirrorDoc.idToNode.has(6)).toBe(false);
      expect(mirrorDoc.idToNode.has(7)).toBe(false);
      expect(field.value).toBe("user typing");

      // Unfocus and apply new server value -> updates cleanly.
      focusedIds.delete(8);
      expect(mirrorDoc.applyOps({ val: [[8, { value: "agent-updated" }]] }).ok).toBe(true);
      expect(field.value).toBe("agent-updated");
    } finally {
      cleanup();
    }
  });

  it("round-trips live collector mutations, CSSOM insertRule, shadow DOM, and password redaction", async () => {
    const targetFrame = document.createElement("iframe");
    document.body.appendChild(targetFrame);
    const targetDoc = targetFrame.contentDocument!;
    const targetWin = targetFrame.contentWindow!;
    targetDoc.open();
    targetDoc.write("<!doctype html><html><head></head><body></body></html>");
    targetDoc.close();

    const mirrorDoc = createMirrorDocument({
      doc: targetDoc,
      win: targetWin,
      getAssetBase: () => "https://env.example.test/api/preview-mirror/asset/k/",
    });

    const fixtureRoot = document.createElement("div");
    fixtureRoot.id = "dm-roundtrip-root";
    fixtureRoot.innerHTML = `<p id="greeting">hello</p><input id="pw" type="password" value="top-secret"><style id="dyn-style"></style><div id="shadow-host"></div>`;
    document.body.appendChild(fixtureRoot);

    const pwInput = fixtureRoot.querySelector("#pw") as HTMLInputElement;
    pwInput.value = "top-secret-live";

    const host = fixtureRoot.querySelector("#shadow-host")!;
    const sr = host.attachShadow({ mode: "open" });
    const shadowText = document.createElement("em");
    shadowText.textContent = "in-shadow";
    sr.appendChild(shadowText);

    const pendingSnapAdds: MirrorAddOp[] = [];
    let snapMeta: MirrorSnapshotMeta | null = null;
    const rawMessages: string[] = [];

    const collector: CollectorHandle | null = collectorMain({
      bindingName: "__testUnusedBinding",
      apiKey: "__testCollectorApi",
      chunkMaxBytes: 64 * 1024,
      allowSubframe: true,
      onMessage: (raw) => {
        rawMessages.push(raw);
        const parsed = parseCollectorEnvelope(raw);
        if (!parsed) return;
        if (parsed.header.k === "snap" && parsed.body) {
          const payload = JSON.parse(parsed.body) as {
            meta?: MirrorSnapshotMeta;
            add: MirrorAddOp[];
          };
          if (parsed.header.part === 0) {
            pendingSnapAdds.length = 0;
            snapMeta = payload.meta ?? null;
          }
          pendingSnapAdds.push(...payload.add);
          if (parsed.header.last && snapMeta) {
            mirrorDoc.applySnapshot(snapMeta, pendingSnapAdds);
          }
        } else if (parsed.header.k === "ops" && parsed.body) {
          const ops = JSON.parse(parsed.body) as MirrorOps;
          mirrorDoc.applyOps(ops);
        }
      },
    });

    try {
      expect(collector).not.toBeNull();
      expect(targetDoc.getElementById("greeting")?.textContent).toBe("hello");
      // Password value must NEVER be mirrored or appear in any emitted message.
      const mirroredPw = targetDoc.getElementById("pw") as HTMLInputElement | null;
      expect(mirroredPw?.value).toBe("");
      expect(rawMessages.some((m) => m.includes("top-secret"))).toBe(false);

      // Mutate DOM text + CSSOM insertRule + shadow child
      fixtureRoot.querySelector("#greeting")!.textContent = "updated-greeting";
      const dynStyle = fixtureRoot.querySelector("#dyn-style") as HTMLStyleElement;
      dynStyle.sheet?.insertRule(".cssom-rule { color: rgb(10, 20, 30); }", 0);
      shadowText.textContent = "shadow-updated";

      await vi.waitFor(() => {
        expect(targetDoc.getElementById("greeting")?.textContent).toBe("updated-greeting");
        const mirroredStyle = targetDoc.getElementById("dyn-style");
        expect(mirroredStyle?.textContent).toContain(".cssom-rule");
        const mirroredHost = targetDoc.getElementById("shadow-host");
        expect(mirroredHost?.shadowRoot?.textContent).toContain("shadow-updated");
      });
    } finally {
      collector?.dispose();
      fixtureRoot.remove();
      targetFrame.remove();
    }
  });

  it("preserves 'self' and sanitizes arbitrary origins in buildMirrorSrcdoc", () => {
    const selfDoc = buildMirrorSrcdoc("'self'");
    expect(selfDoc).toContain("img-src 'self' data: blob:");
    expect(selfDoc).toContain("style-src 'self' 'unsafe-inline'");
    expect(selfDoc).toContain("font-src 'self' data:");
    expect(selfDoc).not.toContain("img-src self ");

    const validOriginDoc = buildMirrorSrcdoc("https://env.example.test/api/preview?x=1");
    expect(validOriginDoc).toContain("img-src https://env.example.test data: blob:");
    expect(validOriginDoc).toContain("style-src https://env.example.test 'unsafe-inline'");
    expect(validOriginDoc).toContain("font-src https://env.example.test data:");

    const injectedDoc = buildMirrorSrcdoc("https://evil.test; script-src 'unsafe-inline'");
    expect(injectedDoc).toContain("script-src 'none'");
    expect(injectedDoc).toContain("img-src 'self' data: blob:");
    expect(injectedDoc).not.toContain("evil.test");

    const quoteBreakoutDoc = buildMirrorSrcdoc('"><script>alert(1)</script>');
    expect(quoteBreakoutDoc).toContain("img-src 'self' data: blob:");
    expect(quoteBreakoutDoc).not.toContain("<script>");
  });

  it("strips navigational/targeting attrs and neutralizes SVG <a> and <area> hrefs while keeping SVG text copyable", () => {
    const { targetDoc, mirrorDoc, cleanup } = createHarness();
    try {
      const SVG_NS = "http://www.w3.org/2000/svg";
      const meta: MirrorSnapshotMeta = {
        url: "https://site.example.test/docs/page",
        baseURI: "https://site.example.test/docs/page",
        title: "Navigation Hardening",
        rootId: 1,
        rootAttrs: {},
        adoptedCss: [],
        scroll: [0, 0],
        viewport: { width: 800, height: 600 },
      };
      const adds: MirrorAddOp[] = [
        { parent: 1, before: null, node: { id: 2, t: 1, tag: "body" } },
        {
          parent: 2,
          before: null,
          node: {
            id: 3,
            t: 1,
            tag: "a",
            attrs: {
              id: "html-link",
              href: "/hijacked",
              target: "_top",
              download: "payload.html",
              ping: "https://tracker.example.test/ping",
              "xlink:href": "/hijacked",
            },
          },
        },
        { parent: 3, before: null, node: { id: 4, t: 3, v: "HTML Link" } },
        { parent: 2, before: null, node: { id: 5, t: 1, tag: "svg", ns: SVG_NS } },
        {
          parent: 5,
          before: null,
          node: {
            id: 6,
            t: 1,
            tag: "a",
            ns: SVG_NS,
            attrs: {
              id: "svg-link",
              target: "_top",
              href: "/hijacked",
              "xlink:href": "/hijacked",
              "xlink:show": "new",
            },
          },
        },
        {
          parent: 6,
          before: null,
          node: { id: 7, t: 1, tag: "text", ns: SVG_NS, attrs: { id: "svg-label" } },
        },
        { parent: 7, before: null, node: { id: 8, t: 3, v: "Copyable SVG text" } },
        { parent: 2, before: null, node: { id: 9, t: 1, tag: "map", attrs: { name: "m" } } },
        {
          parent: 9,
          before: null,
          node: {
            id: 10,
            t: 1,
            tag: "area",
            attrs: {
              id: "map-area",
              shape: "rect",
              coords: "0,0,50,50",
              href: "/hijacked",
              "xlink:href": "/hijacked",
              target: "_top",
              download: "x",
              ping: "https://tracker.example.test/ping",
            },
          },
        },
        {
          parent: 2,
          before: null,
          node: {
            id: 11,
            t: 1,
            tag: "form",
            attrs: { id: "f", action: "/hijacked", target: "_top" },
          },
        },
        {
          parent: 11,
          before: null,
          node: {
            id: 12,
            t: 1,
            tag: "button",
            attrs: {
              id: "submit-btn",
              type: "submit",
              formaction: "/hijacked",
              formtarget: "_top",
            },
          },
        },
      ];

      expect(mirrorDoc.applySnapshot(meta, adds).ok).toBe(true);

      const htmlLink = targetDoc.getElementById("html-link");
      expect(htmlLink?.getAttribute("href")).toBe("https://site.example.test/hijacked");
      expect(htmlLink?.getAttribute("target")).toBeNull();
      expect(htmlLink?.getAttribute("download")).toBeNull();
      expect(htmlLink?.getAttribute("ping")).toBeNull();
      expect(htmlLink?.getAttributeNS("http://www.w3.org/1999/xlink", "href")).toBeNull();

      const svgLink = targetDoc.getElementById("svg-link");
      expect(svgLink).not.toBeNull();
      expect(svgLink?.getAttribute("href")).toBeNull();
      expect(svgLink?.getAttribute("target")).toBeNull();
      expect(svgLink?.getAttribute("xlink:show")).toBeNull();
      expect(svgLink?.getAttributeNS("http://www.w3.org/1999/xlink", "href")).toBeNull();
      expect(targetDoc.getElementById("svg-label")?.textContent).toBe("Copyable SVG text");

      const area = targetDoc.getElementById("map-area");
      expect(area).not.toBeNull();
      expect(area?.getAttribute("href")).toBeNull();
      expect(area?.getAttribute("target")).toBeNull();
      expect(area?.getAttribute("download")).toBeNull();
      expect(area?.getAttribute("ping")).toBeNull();
      expect(area?.getAttributeNS("http://www.w3.org/1999/xlink", "href")).toBeNull();

      const form = targetDoc.getElementById("f");
      expect(form?.getAttribute("action")).toBeNull();
      expect(form?.getAttribute("target")).toBeNull();

      const submitBtn = targetDoc.getElementById("submit-btn");
      expect(submitBtn?.getAttribute("formaction")).toBeNull();
      expect(submitBtn?.getAttribute("formtarget")).toBeNull();

      // Dynamic attribute ops cannot re-introduce stripped navigational attributes either.
      expect(
        mirrorDoc.applyOps({
          attr: [
            [6, "xlink:href", "/hijacked-later"],
            [6, "href", "/hijacked-later"],
            [6, "target", "_top"],
            [10, "href", "/hijacked-later"],
            [12, "formaction", "/hijacked-later"],
            [12, "formtarget", "_top"],
          ],
        }).ok,
      ).toBe(true);
      expect(svgLink?.getAttributeNS("http://www.w3.org/1999/xlink", "href")).toBeNull();
      expect(svgLink?.getAttribute("href")).toBeNull();
      expect(svgLink?.getAttribute("target")).toBeNull();
      expect(area?.getAttribute("href")).toBeNull();
      expect(submitBtn?.getAttribute("formaction")).toBeNull();
      expect(submitBtn?.getAttribute("formtarget")).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("prevents default on click and auxclick for HTML <a>, SVG <a>, and <area>, and tolerates cross-origin dispose", () => {
    const { targetDoc, mirrorDoc, cleanup } = createHarness();
    const targetWin = targetDoc.defaultView!;
    const binding = bindMirrorInput({
      doc: targetDoc,
      win: targetWin,
      clientId: "test-client",
      getDocument: () => mirrorDoc,
      getControl: () => ({
        canOperate: true,
        controller: "you",
        generation: 1,
        dialog: null,
      }),
      send: () => true,
      onPlaceholderInteract: () => undefined,
    });

    try {
      targetDoc.body.innerHTML = `
        <a id="html-a" href="https://site.example.test/page"><span id="html-a-child">go</span></a>
        <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
          <a id="svg-a" xlink:href="/hijacked"><text id="svg-a-text">svg</text></a>
        </svg>
        <map name="m"><area id="map-area" href="/hijacked" shape="rect" coords="0,0,10,10" /></map>
      `;

      const targets = [
        targetDoc.getElementById("html-a")!,
        targetDoc.getElementById("html-a-child")!,
        targetDoc.getElementById("svg-a")!,
        targetDoc.getElementById("svg-a-text")!,
        targetDoc.getElementById("map-area")!,
      ];

      for (const el of targets) {
        const clickEvent = new targetWin.MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          button: 0,
        });
        el.dispatchEvent(clickEvent);
        expect(clickEvent.defaultPrevented).toBe(true);

        const auxClickEvent = new targetWin.MouseEvent("auxclick", {
          bubbles: true,
          cancelable: true,
          button: 1,
        });
        el.dispatchEvent(auxClickEvent);
        expect(auxClickEvent.defaultPrevented).toBe(true);
      }

      // Simulate cross-origin WindowProxy throwing SecurityError during teardown.
      const origRemove = targetWin.removeEventListener.bind(targetWin);
      vi.spyOn(targetWin, "removeEventListener").mockImplementation(() => {
        throw new DOMException(
          "Blocked a frame from accessing a cross-origin frame.",
          "SecurityError",
        );
      });
      expect(() => binding.dispose()).not.toThrow();
      targetWin.removeEventListener = origRemove;
    } finally {
      binding.dispose();
      cleanup();
    }
  });

  it("resets srcdoc and requests resync when mirror iframe navigates cross-origin (contentDocument becomes null)", async () => {
    mirrorViewMocks.requestResync.mockReset();
    mirrorViewMocks.setWantDom.mockReset();
    mirrorViewMocks.stop.mockReset();

    const viewport = { width: 800, height: 600 } as const;
    const control = {
      canOperate: true,
      controller: "you",
      generation: 1,
      dialog: null,
    } as const;
    const envId = EnvironmentId.make("env-mirror-sec");

    function MirrorHarness() {
      const mirror = usePreviewDomMirror({
        enabled: true,
        environmentId: envId,
        threadId: "thread-sec",
        tabId: "tab-sec",
        visible: true,
        documentHidden: false,
        viewport,
        control,
        colorScheme: "light",
        send: () => true,
        onPointer: () => undefined,
        onFirstReady: () => undefined,
      });
      return createElement(
        "div",
        { style: { width: "400px", height: "300px", position: "relative" } },
        mirror.element,
      );
    }

    await using screen = await render(createElement(MirrorHarness), {
      router: false,
      locale: false,
    });

    const iframe = screen.container.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    expect(iframe.getAttribute("sandbox")).toBe("allow-same-origin");

    // Wait for initial srcdoc load to populate loadedDocRef.
    await vi.waitFor(() => {
      expect(iframe.contentDocument).not.toBeNull();
      expect(
        iframe.contentDocument?.head.querySelector('meta[http-equiv="Content-Security-Policy"]'),
      ).not.toBeNull();
    });

    // Simulate cross-origin navigation: contentDocument becomes null and iframe fires load.
    let resetSrcdocCalls = 0;
    const srcdocDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "srcdoc")!;
    Object.defineProperty(iframe, "srcdoc", {
      configurable: true,
      get() {
        return srcdocDesc.get!.call(this);
      },
      set(val: string) {
        resetSrcdocCalls += 1;
        srcdocDesc.set!.call(this, val);
      },
    });
    Object.defineProperty(iframe, "contentDocument", {
      configurable: true,
      get: () => null,
    });

    iframe.dispatchEvent(new Event("load"));

    await vi.waitFor(() => {
      expect(mirrorViewMocks.requestResync).toHaveBeenCalledWith("frame-navigated");
    });
    expect(resetSrcdocCalls).toBeGreaterThanOrEqual(1);
    const wrapper = screen.container.querySelector("[data-preview-render-mode]");
    expect(wrapper?.getAttribute("data-preview-render-mode")).toBe("stream");
  });

  it("caps unauthorized mirrorAccess refreshes at MAX_AUTH_REFUSALS and resets on tab switch", async () => {
    mirrorViewMocks.reset();
    mirrorViewMocks.requestResync.mockReset();
    mirrorViewMocks.setWantDom.mockReset();
    mirrorViewMocks.stop.mockReset();
    mirrorViewMocks.refreshAccess.mockClear();

    const viewport = { width: 800, height: 600 } as const;
    const control = {
      canOperate: true,
      controller: "you",
      generation: 1,
      dialog: null,
    } as const;
    const envId = EnvironmentId.make("env-mirror-auth");

    function AuthHarness(props: { readonly tabId: string }) {
      const mirror = usePreviewDomMirror({
        enabled: true,
        environmentId: envId,
        threadId: "thread-auth",
        tabId: props.tabId,
        visible: true,
        documentHidden: false,
        viewport,
        control,
        colorScheme: "light",
        send: () => true,
        onPointer: () => undefined,
        onFirstReady: () => undefined,
      });
      return createElement(
        "div",
        { style: { width: "400px", height: "300px", position: "relative" } },
        mirror.element,
      );
    }

    await using screen = await render(createElement(AuthHarness, { tabId: "tab-1" }), {
      router: false,
      locale: false,
    });

    await vi.waitFor(() => {
      expect(mirrorViewMocks.createdClients).toHaveLength(1);
    });

    // First refusal triggers one access refresh and reconnects with the refreshed access object.
    mirrorViewMocks.createdClients[0]!.events.onUnauthorized();
    await vi.waitFor(() => {
      expect(mirrorViewMocks.refreshAccess).toHaveBeenCalledTimes(1);
      expect(mirrorViewMocks.createdClients).toHaveLength(2);
    });

    // Second refusal hits MAX_AUTH_REFUSALS, marks the tab unavailable, and stops refreshing.
    mirrorViewMocks.createdClients[1]!.events.onUnauthorized();
    await vi.waitFor(() => {
      expect(screen.container.querySelector("iframe")).toBeNull();
    });
    expect(mirrorViewMocks.refreshAccess).toHaveBeenCalledTimes(1);
    expect(mirrorViewMocks.createdClients).toHaveLength(2);

    // Switching to a different tab resets the refusal counter and allows a fresh connection.
    await screen.rerender(createElement(AuthHarness, { tabId: "tab-2" }));
    await vi.waitFor(() => {
      expect(mirrorViewMocks.createdClients).toHaveLength(3);
      expect(screen.container.querySelector("iframe")).not.toBeNull();
    });
  });

  it("handles Shadow DOM clicks, auxclicks, submits, file inputs, selects, and inputs inside sandbox='allow-same-origin' iframe", async () => {
    const iframe = document.createElement("iframe");
    const loaded = new Promise<void>((resolve) => {
      iframe.addEventListener("load", () => resolve(), { once: true });
    });
    iframe.setAttribute("sandbox", "allow-same-origin");
    iframe.srcdoc = buildMirrorSrcdoc("'self'");
    iframe.style.width = "400px";
    iframe.style.height = "300px";
    document.body.appendChild(iframe);

    try {
      await loaded;
      expect(
        iframe.contentDocument?.head.querySelector('meta[http-equiv="Content-Security-Policy"]'),
      ).not.toBeNull();
      const targetDoc = iframe.contentDocument!;
      const targetWin = targetDoc.defaultView!;

      const sent: PreviewStreamInput[] = [];
      let binding: ReturnType<typeof bindMirrorInput> | null = null;
      const mirrorDoc = createMirrorDocument({
        doc: targetDoc,
        win: targetWin,
        getAssetBase: () => "https://env.example.test/api/preview-mirror/asset/k/",
        isFocusedNode: (id) => binding?.isFocusedNode(id) ?? false,
      });
      binding = bindMirrorInput({
        doc: targetDoc,
        win: targetWin,
        clientId: "shadow-client",
        getDocument: () => mirrorDoc,
        getControl: () => ({
          canOperate: true,
          controller: "you",
          generation: 1,
          dialog: null,
        }),
        send: (msg) => {
          sent.push(msg);
          return true;
        },
        onPlaceholderInteract: () => undefined,
      });

      try {
        const meta: MirrorSnapshotMeta = {
          url: "https://site.example.test/",
          baseURI: "https://site.example.test/",
          title: "Shadow Test",
          rootId: 1,
          rootAttrs: {},
          adoptedCss: [],
          scroll: [0, 0],
          viewport: { width: 400, height: 300 },
        };
        const adds: MirrorAddOp[] = [
          { parent: 1, before: null, node: { id: 2, t: 1, tag: "body" } },
          {
            parent: 2,
            before: null,
            node: { id: 3, t: 1, tag: "div", attrs: { id: "light-text" } },
          },
          { parent: 3, before: null, node: { id: 4, t: 3, v: "Selectable light text" } },
          {
            parent: 2,
            before: null,
            node: { id: 5, t: 1, tag: "div", attrs: { id: "host" }, shadowId: 6 },
          },
          {
            parent: 6,
            before: null,
            node: {
              id: 7,
              t: 1,
              tag: "a",
              attrs: { id: "shadow-link", href: "https://evil.example.test/hijack" },
            },
          },
          {
            parent: 7,
            before: null,
            node: { id: 8, t: 1, tag: "span", attrs: { id: "shadow-link-label" } },
          },
          { parent: 8, before: null, node: { id: 9, t: 3, v: "Shadow Link" } },
          {
            parent: 6,
            before: null,
            node: { id: 10, t: 1, tag: "form", attrs: { id: "shadow-form" } },
          },
          {
            parent: 10,
            before: null,
            node: {
              id: 11,
              t: 1,
              tag: "button",
              attrs: { id: "shadow-submit", type: "submit" },
            },
          },
          {
            parent: 10,
            before: null,
            node: {
              id: 12,
              t: 1,
              tag: "input",
              attrs: { id: "shadow-file", type: "file" },
            },
          },
          {
            parent: 10,
            before: null,
            node: {
              id: 13,
              t: 1,
              tag: "input",
              attrs: { id: "shadow-input", type: "text" },
              val: "init",
            },
          },
          {
            parent: 10,
            before: null,
            node: { id: 14, t: 1, tag: "select", attrs: { id: "shadow-select" }, sel: 0 },
          },
          {
            parent: 14,
            before: null,
            node: { id: 15, t: 1, tag: "option", attrs: { value: "a" } },
          },
          { parent: 15, before: null, node: { id: 16, t: 3, v: "A" } },
          {
            parent: 14,
            before: null,
            node: { id: 17, t: 1, tag: "option", attrs: { value: "b" } },
          },
          { parent: 17, before: null, node: { id: 18, t: 3, v: "B" } },
          {
            parent: 2,
            before: null,
            node: {
              id: 19,
              t: 1,
              tag: "div",
              attrs: { id: "scroller", style: "height: 80px; overflow: auto;" },
            },
          },
          {
            parent: 19,
            before: null,
            node: { id: 20, t: 1, tag: "div", attrs: { style: "height: 500px;" } },
          },
        ];

        expect(mirrorDoc.applySnapshot(meta, adds).ok).toBe(true);

        // Defense-in-depth: sandbox without allow-scripts prevents inline scripts from executing.
        const injectedScript = targetDoc.createElement("script");
        injectedScript.textContent = "window.__sandboxExecuted = true;";
        targetDoc.body.appendChild(injectedScript);
        expect(
          (targetWin as unknown as { __sandboxExecuted?: boolean }).__sandboxExecuted,
        ).toBeUndefined();

        const shadowRoot = targetDoc.getElementById("host")!.shadowRoot!;
        const shadowLinkLabel = shadowRoot.getElementById("shadow-link-label")!;
        const shadowSubmit = shadowRoot.getElementById("shadow-submit")!;
        const shadowFile = shadowRoot.getElementById("shadow-file")!;
        const shadowInput = shadowRoot.getElementById("shadow-input") as HTMLInputElement;
        const shadowSelect = shadowRoot.getElementById("shadow-select") as HTMLSelectElement;

        // Shadow DOM link click & auxclick must be defaultPrevented (no iframe navigation!).
        const clickLink = new targetWin.MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          composed: true,
          button: 0,
        });
        shadowLinkLabel.dispatchEvent(clickLink);
        expect(clickLink.defaultPrevented).toBe(true);

        const auxClickLink = new targetWin.MouseEvent("auxclick", {
          bubbles: true,
          cancelable: true,
          composed: true,
          button: 1,
        });
        shadowLinkLabel.dispatchEvent(auxClickLink);
        expect(auxClickLink.defaultPrevented).toBe(true);

        // Light DOM click fires parent-attached listeners inside sandbox='allow-same-origin'.
        sent.length = 0;
        const lightDiv = targetDoc.getElementById("light-text")!;
        lightDiv.dispatchEvent(
          new targetWin.MouseEvent("mousedown", { bubbles: true, composed: true, button: 0 }),
        );
        lightDiv.dispatchEvent(
          new targetWin.MouseEvent("mouseup", { bubbles: true, composed: true, button: 0 }),
        );
        expect(
          sent.some(
            (m) =>
              m.type === "mirror" &&
              m.op.k === "pointer" &&
              m.op.action === "up" &&
              m.op.node === 3,
          ),
        ).toBe(true);

        // Shadow DOM pointer hit targets the inner shadow span (node 8), NOT the shadow host (node 5).
        sent.length = 0;
        shadowLinkLabel.dispatchEvent(
          new targetWin.MouseEvent("mousedown", { bubbles: true, composed: true, button: 0 }),
        );
        shadowLinkLabel.dispatchEvent(
          new targetWin.MouseEvent("mouseup", { bubbles: true, composed: true, button: 0 }),
        );
        expect(
          sent.some(
            (m) =>
              m.type === "mirror" &&
              m.op.k === "pointer" &&
              m.op.action === "up" &&
              m.op.node === 8,
          ),
        ).toBe(true);

        // Shadow DOM submit button & file input clicks must be defaultPrevented.
        const clickSubmit = new targetWin.MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          composed: true,
        });
        shadowSubmit.dispatchEvent(clickSubmit);
        expect(clickSubmit.defaultPrevented).toBe(true);

        const clickFile = new targetWin.MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          composed: true,
        });
        shadowFile.dispatchEvent(clickFile);
        expect(clickFile.defaultPrevented).toBe(true);

        // Shadow DOM input focus, deep activeElement echo guard, and value sync.
        sent.length = 0;
        shadowInput.focus();
        expect(binding.isFocusedNode(13)).toBe(true);
        shadowInput.value = "typed-in-shadow";
        shadowInput.dispatchEvent(new targetWin.Event("input", { bubbles: true, composed: true }));
        expect(
          sent.some(
            (m) =>
              m.type === "mirror" &&
              m.op.k === "value" &&
              m.op.node === 13 &&
              m.op.value === "typed-in-shadow",
          ),
        ).toBe(true);

        // Enter key inside Shadow DOM input prevents form submit via deep activeElement traversal.
        const enterKey = new targetWin.KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          composed: true,
        });
        shadowInput.dispatchEvent(enterKey);
        expect(enterKey.defaultPrevented).toBe(true);

        // Server echo does not clobber focused Shadow DOM input.
        expect(mirrorDoc.applyOps({ val: [[13, { value: "stale-echo" }]] }).ok).toBe(true);
        expect(shadowInput.value).toBe("typed-in-shadow");

        // Shadow DOM native <select> syncs selectedIndex via composed input event.
        sent.length = 0;
        shadowSelect.selectedIndex = 1;
        shadowSelect.dispatchEvent(new targetWin.Event("input", { bubbles: true, composed: true }));
        expect(
          sent.some(
            (m) =>
              m.type === "mirror" &&
              m.op.k === "value" &&
              m.op.node === 14 &&
              m.op.selectedIndex === 1,
          ),
        ).toBe(true);

        // Light DOM scroll listener fires inside sandbox='allow-same-origin'.
        sent.length = 0;
        const scroller = targetDoc.getElementById("scroller")!;
        scroller.scrollTop = 120;
        scroller.dispatchEvent(new targetWin.Event("scroll", { bubbles: false }));
        await vi.waitFor(() => {
          expect(
            sent.some(
              (m) =>
                m.type === "mirror" && m.op.k === "scroll" && m.op.node === 19 && m.op.top === 120,
            ),
          ).toBe(true);
        });

        // Text selection works inside sandbox='allow-same-origin' once input is blurred.
        shadowInput.blur();
        const range = targetDoc.createRange();
        const lightTextNode = targetDoc.getElementById("light-text")!.firstChild!;
        range.selectNodeContents(lightTextNode);
        const sel = targetWin.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        expect(sel.toString()).toBe("Selectable light text");
      } finally {
        binding.dispose();
      }
    } finally {
      iframe.remove();
    }
  });

  it("cleanly ignores dynamic ops targeting applier-blocked elements and preserves no-referrer meta", async () => {
    const { targetDoc, mirrorDoc, cleanup } = createHarness();
    try {
      const meta: MirrorSnapshotMeta = {
        url: "https://site.example.test/",
        baseURI: "https://site.example.test/",
        title: "Blocked Ops & Referrer Test",
        rootId: 1,
        rootAttrs: {},
        adoptedCss: [],
        scroll: [0, 0],
        viewport: { width: 800, height: 600 },
      };
      const adds: MirrorAddOp[] = [
        { parent: 1, before: null, node: { id: 2, t: 1, tag: "head" } },
        {
          parent: 2,
          before: null,
          node: {
            id: 3,
            t: 1,
            tag: "meta",
            attrs: { name: "referrer", content: "unsafe-url" },
          },
        },
        {
          parent: 2,
          before: null,
          node: {
            id: 4,
            t: 1,
            tag: "link",
            attrs: { rel: "canonical", href: "https://site.example.test/" },
          },
        },
        { parent: 1, before: null, node: { id: 5, t: 1, tag: "body" } },
      ];

      expect(mirrorDoc.applySnapshot(meta, adds).ok).toBe(true);

      // Malicious <meta name="referrer" content="unsafe-url"> stripped; no-referrer preserved.
      const referrerMetas = Array.from(targetDoc.head.querySelectorAll('meta[name="referrer"]'));
      expect(referrerMetas).toHaveLength(1);
      expect(referrerMetas[0]?.getAttribute("content")).toBe("no-referrer");

      // Dynamic insertion of applier-blocked elements (<object>, <embed>, non-allowlisted <link>,
      // <meta name="referrer">) with children, attrs, text, and removal must NOT fail with missing-parent.
      const insertBlocked: MirrorOps = {
        add: [
          { parent: 5, before: null, node: { id: 100, t: 1, tag: "object" } },
          { parent: 100, before: null, node: { id: 101, t: 1, tag: "span" } },
          { parent: 101, before: null, node: { id: 102, t: 3, v: "fallback" } },
          { parent: 5, before: null, node: { id: 103, t: 1, tag: "embed" } },
          {
            parent: 2,
            before: null,
            node: { id: 104, t: 1, tag: "meta", attrs: { name: "referrer", content: "origin" } },
          },
          { parent: 4, before: null, node: { id: 105, t: 3, v: "ignored-child-of-skipped-link" } },
        ],
      };
      expect(mirrorDoc.applyOps(insertBlocked)).toEqual({ ok: true });
      expect(targetDoc.querySelector("object")).toBeNull();
      expect(targetDoc.querySelector("embed")).toBeNull();
      expect(targetDoc.head.querySelectorAll('meta[name="referrer"]')).toHaveLength(1);
      expect(targetDoc.head.querySelector('meta[name="referrer"]')?.getAttribute("content")).toBe(
        "no-referrer",
      );

      // Subsequent mutations and removals on skipped subtrees also succeed cleanly.
      expect(
        mirrorDoc.applyOps({
          attr: [[101, "class", "active"]],
          text: [[102, "updated-fallback"]],
          rm: [100, 103, 104],
        }),
      ).toEqual({ ok: true });

      // Genuine drift (unknown parent ID that was never skipped) still fails with missing-parent.
      expect(
        mirrorDoc.applyOps({
          add: [{ parent: 9999, before: null, node: { id: 200, t: 1, tag: "div" } }],
        }),
      ).toEqual({ ok: false, reason: "missing-parent" });
    } finally {
      cleanup();
    }

    // Collector round-trip: dynamically inserting <object><span>...</span></object>, <embed>,
    // <link rel="canonical">, and <meta name="referrer"> produces zero applyOps errors.
    const targetFrame = document.createElement("iframe");
    document.body.appendChild(targetFrame);
    const liveDoc = targetFrame.contentDocument!;
    const liveWin = targetFrame.contentWindow!;
    liveDoc.open();
    liveDoc.write("<!doctype html><html><head></head><body></body></html>");
    liveDoc.close();
    const liveMirror = createMirrorDocument({
      doc: liveDoc,
      win: liveWin,
      getAssetBase: () => "https://env.example.test/api/preview-mirror/asset/k/",
    });
    const host = document.createElement("div");
    host.id = "dm-blocked-live-root";
    document.body.appendChild(host);

    const applyResults: Array<{ ok: boolean; reason?: string }> = [];
    const snapAdds: MirrorAddOp[] = [];
    let snapMeta: MirrorSnapshotMeta | null = null;
    const collector = collectorMain({
      bindingName: "__testBlockedBinding",
      apiKey: "__testBlockedCollectorApi",
      allowSubframe: true,
      onMessage: (raw) => {
        const parsed = parseCollectorEnvelope(raw);
        if (!parsed || !parsed.body) return;
        if (parsed.header.k === "snap") {
          const payload = JSON.parse(parsed.body) as {
            meta?: MirrorSnapshotMeta;
            add: MirrorAddOp[];
          };
          if (parsed.header.part === 0) {
            snapAdds.length = 0;
            snapMeta = payload.meta ?? null;
          }
          snapAdds.push(...payload.add);
          if (parsed.header.last && snapMeta) {
            applyResults.push(liveMirror.applySnapshot(snapMeta, snapAdds));
          }
        } else if (parsed.header.k === "ops") {
          applyResults.push(liveMirror.applyOps(JSON.parse(parsed.body) as MirrorOps));
        }
      },
    });

    try {
      const obj = document.createElement("object");
      const fallback = document.createElement("span");
      fallback.textContent = "plugin-fallback";
      obj.appendChild(fallback);
      const embed = document.createElement("embed");
      const link = document.createElement("link");
      link.setAttribute("rel", "canonical");
      link.setAttribute("href", "https://site.example.test/");
      const refMeta = document.createElement("meta");
      refMeta.setAttribute("name", "referrer");
      refMeta.setAttribute("content", "unsafe-url");
      const marker = document.createElement("p");
      marker.id = "after-blocked";
      marker.textContent = "still-synced";
      host.append(obj, embed, link, refMeta, marker);

      await vi.waitFor(() => {
        expect(liveDoc.getElementById("after-blocked")?.textContent).toBe("still-synced");
      });
      expect(applyResults.every((r) => r.ok)).toBe(true);
      expect(liveDoc.querySelector("object")).toBeNull();
      expect(liveDoc.querySelector("embed")).toBeNull();
      expect(liveDoc.querySelector('link[rel="canonical"]')).toBeNull();
      expect(liveDoc.head.querySelector('meta[name="referrer"]')?.getAttribute("content")).toBe(
        "no-referrer",
      );
    } finally {
      collector?.dispose();
      host.remove();
      targetFrame.remove();
    }
  });
});
