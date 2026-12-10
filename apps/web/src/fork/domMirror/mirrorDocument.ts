import type {
  MirrorAddOp,
  MirrorNodeData,
  MirrorOps,
  MirrorSnapshotMeta,
} from "@t3tools/contracts/fork/previewDomMirror";
import { rewriteCssUrls } from "@t3tools/shared/fork/previewDomMirror/cssUrls";

const BLOCKED_TAGS = new Set([
  "script",
  "noscript",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "base",
  "portal",
]);

const PROXY_SRC_TAGS = new Set(["img", "source", "audio", "track", "input"]);
const ALLOWED_LINK_RELS = new Set(["stylesheet", "icon", "shortcut icon", "apple-touch-icon"]);
const BLOCKED_ATTRS = new Set([
  "integrity",
  "nonce",
  "crossorigin",
  "srcdoc",
  "target",
  "formtarget",
  "download",
  "ping",
  "action",
  "formaction",
  "xlink:show",
]);
const URL_ATTRS = new Set(["href", "src", "poster", "xlink:href"]);
const UNSAFE_URL_SCHEME = /^\s*(?:javascript|vbscript):/i;

const SAFE_HTTP_ORIGIN = /^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;

function sanitizeAssetOrigin(assetOrigin: string): string {
  const trimmed = assetOrigin.trim();
  if (trimmed === "'self'") return "'self'";
  const parsed = URL.parse(trimmed);
  if (
    parsed &&
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    parsed.origin !== "null" &&
    SAFE_HTTP_ORIGIN.test(parsed.origin)
  ) {
    return parsed.origin;
  }
  return "'self'";
}

export function buildMirrorSrcdoc(assetOrigin: string): string {
  const safeOrigin = sanitizeAssetOrigin(assetOrigin);
  const csp = [
    "default-src 'none'",
    "script-src 'none'",
    `img-src ${safeOrigin} data: blob:`,
    `style-src ${safeOrigin} 'unsafe-inline'`,
    `font-src ${safeOrigin} data:`,
    "media-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"></head><body></body></html>`;
}

export interface MirrorDocumentOptions {
  readonly doc: Document;
  readonly win: Window | null;
  readonly getAssetBase: () => string;
  readonly isFocusedNode?: (id: number) => boolean;
  readonly onServerScrollApplied?: (target: Node | null) => void;
}

export interface MirrorApplyResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface MirrorDocumentHandle {
  readonly idToNode: ReadonlyMap<number, Node>;
  readonly getNodeId: (node: Node) => number | undefined;
  readonly applySnapshot: (
    meta: MirrorSnapshotMeta,
    adds: ReadonlyArray<MirrorAddOp>,
  ) => MirrorApplyResult;
  readonly applyOps: (ops: MirrorOps) => MirrorApplyResult;
  readonly applyServerScroll: (nodeId: number, left: number, top: number) => void;
  readonly reset: () => void;
}

export function createMirrorDocument(options: MirrorDocumentOptions): MirrorDocumentHandle {
  const { doc, win } = options;
  let idToNode = new Map<number, Node>();
  let nodeToId = new WeakMap<Node, number>();
  let skippedIds = new Set<number>();
  let skippedChildren = new Map<number, Set<number>>();
  let pageBaseUrl = "";

  const linkSkippedChild = (parentId: number, childId: number): void => {
    let children = skippedChildren.get(parentId);
    if (!children) {
      children = new Set<number>();
      skippedChildren.set(parentId, children);
    }
    children.add(childId);
  };

  const markSkipped = (rec: MirrorNodeData, parentId?: number): void => {
    skippedIds.add(rec.id);
    if (parentId !== undefined) {
      linkSkippedChild(parentId, rec.id);
    }
    if (rec.t === 1 && rec.shadowId !== undefined) {
      skippedIds.add(rec.shadowId);
      linkSkippedChild(rec.id, rec.shadowId);
    }
  };

  const purgeSkipped = (id: number): void => {
    skippedIds.delete(id);
    const children = skippedChildren.get(id);
    if (!children) return;
    skippedChildren.delete(id);
    for (const childId of children) {
      purgeSkipped(childId);
    }
  };

  const toProxyUrl = (rawUrl: string): string => {
    const trimmed = rawUrl.trim();
    if (!trimmed) return trimmed;
    if (UNSAFE_URL_SCHEME.test(trimmed)) return "";
    if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
      if (trimmed.startsWith("data:") || trimmed.startsWith("blob:") || trimmed.startsWith("#")) {
        return trimmed;
      }
      if (pageBaseUrl) {
        try {
          const abs = new URL(trimmed, pageBaseUrl).href;
          if (abs.startsWith("http://") || abs.startsWith("https://")) {
            const base = options.getAssetBase();
            return base ? `${base}?u=${encodeURIComponent(abs)}` : abs;
          }
        } catch {
          return "";
        }
      }
      return trimmed;
    }
    const base = options.getAssetBase();
    return base ? `${base}?u=${encodeURIComponent(trimmed)}` : trimmed;
  };

  const rewriteCssToProxy = (cssText: string): string => {
    if (!cssText) return cssText;
    return rewriteCssUrls(cssText, (rawUrl) => {
      const trimmed = rawUrl.trim();
      if (
        !trimmed ||
        trimmed.startsWith("data:") ||
        trimmed.startsWith("blob:") ||
        trimmed.startsWith("#")
      ) {
        return null;
      }
      if (UNSAFE_URL_SCHEME.test(trimmed)) return "";
      let abs = trimmed;
      if (!abs.startsWith("http://") && !abs.startsWith("https://")) {
        if (!pageBaseUrl) return null;
        try {
          abs = new URL(trimmed, pageBaseUrl).href;
        } catch {
          return null;
        }
      }
      if (!abs.startsWith("http://") && !abs.startsWith("https://")) return null;
      const base = options.getAssetBase();
      return base ? `${base}?u=${encodeURIComponent(abs)}` : abs;
    });
  };

  const rewriteSrcsetToProxy = (srcset: string): string =>
    srcset
      .split(",")
      .map((part) => {
        const trimmed = part.trim();
        if (!trimmed) return "";
        const m = /^(\S+)(\s+.*)?$/.exec(trimmed);
        if (!m) return trimmed;
        const mapped = toProxyUrl(m[1]!);
        return mapped ? mapped + (m[2] ?? "") : "";
      })
      .filter(Boolean)
      .join(", ");

  const purgeSubtree = (node: Node): void => {
    const id = nodeToId.get(node);
    if (id !== undefined) {
      idToNode.delete(id);
      nodeToId.delete(node);
      purgeSkipped(id);
    }
    if (node.nodeType === 1) {
      const el = node as Element;
      if (el.shadowRoot) {
        const srId = nodeToId.get(el.shadowRoot);
        if (srId !== undefined) {
          idToNode.delete(srId);
          nodeToId.delete(el.shadowRoot);
          purgeSkipped(srId);
        }
        for (let c = el.shadowRoot.firstChild; c; c = c.nextSibling) {
          purgeSubtree(c);
        }
      }
    }
    for (let c = node.firstChild; c; c = c.nextSibling) {
      purgeSubtree(c);
    }
  };

  const setSafeAttribute = (el: Element, rawName: string, rawVal: string): void => {
    const lower = rawName.toLowerCase();
    if (lower.startsWith("on") || BLOCKED_ATTRS.has(lower)) return;
    if (lower === "contenteditable") {
      el.setAttribute("data-dm-rich-editor", "1");
      return;
    }

    const tag = el.tagName.toLowerCase();
    if (tag === "meta") {
      if (lower === "http-equiv") return;
      if (lower === "name" && rawVal.toLowerCase().trim() === "referrer") return;
      if (
        lower === "content" &&
        (el.getAttribute("name") ?? "").toLowerCase().trim() === "referrer"
      ) {
        return;
      }
    }

    if (lower === "href" || lower === "xlink:href") {
      // Drop navigational href/xlink:href on <area>, SVG/non-HTML <a>, and MathML elements
      // so inner text remains copyable while browser navigation is impossible.
      if (
        tag === "area" ||
        (tag === "a" &&
          (lower === "xlink:href" || el.namespaceURI !== "http://www.w3.org/1999/xhtml")) ||
        el.namespaceURI === "http://www.w3.org/1998/Math/MathML"
      ) {
        return;
      }
    }

    let finalVal = rawVal;
    if (lower === "style") {
      finalVal = rewriteCssToProxy(rawVal);
    } else if (lower === "srcset") {
      finalVal = rewriteSrcsetToProxy(rawVal);
    } else if (URL_ATTRS.has(lower)) {
      if (UNSAFE_URL_SCHEME.test(rawVal)) {
        if (lower === "href" && tag === "a") finalVal = "#";
        else return;
      } else if (lower === "href" && tag === "a") {
        const trimmed = rawVal.trim();
        if (!trimmed || trimmed.startsWith("#")) {
          finalVal = trimmed || "#";
        } else if (
          trimmed.startsWith("http://") ||
          trimmed.startsWith("https://") ||
          trimmed.startsWith("mailto:") ||
          trimmed.startsWith("tel:")
        ) {
          finalVal = trimmed;
        } else if (pageBaseUrl) {
          try {
            const abs = new URL(trimmed, pageBaseUrl).href;
            finalVal = abs.startsWith("http://") || abs.startsWith("https://") ? abs : "#";
          } catch {
            finalVal = "#";
          }
        } else {
          finalVal = "#";
        }
      } else if (lower === "src" && PROXY_SRC_TAGS.has(tag)) {
        finalVal = toProxyUrl(rawVal);
      } else if (lower === "poster" && tag === "video") {
        finalVal = toProxyUrl(rawVal);
      } else if (lower === "href" && tag === "link") {
        const rel = (el.getAttribute("rel") ?? "").toLowerCase().trim();
        if (ALLOWED_LINK_RELS.has(rel) || rel.includes("stylesheet") || rel.includes("icon")) {
          finalVal = toProxyUrl(rawVal);
        } else {
          return;
        }
      } else if (
        (lower === "href" || lower === "xlink:href") &&
        (tag === "image" || tag === "use")
      ) {
        if (rawVal.startsWith("http://") || rawVal.startsWith("https://")) {
          finalVal = toProxyUrl(rawVal);
        }
      }
    }

    try {
      if (lower === "xlink:href") {
        el.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", finalVal);
      } else {
        el.setAttribute(rawName, finalVal);
      }
    } catch {
      // Ignore malformed attribute names from external pages.
    }
  };

  const paintCanvas = (canvas: HTMLCanvasElement, dataUrl: string): void => {
    if (!dataUrl.startsWith("data:image/")) return;
    const ImageCtor = globalThis.Image;
    if (!ImageCtor) return;
    const img = new ImageCtor();
    img.onload = () => {
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      }
    };
    img.src = dataUrl;
  };

  const syncAdoptedStyles = (
    scope: Document | ShadowRoot,
    cssList: ReadonlyArray<string>,
  ): void => {
    const container = scope === doc ? doc.head : scope;
    if (!container) return;
    const existing = container.querySelectorAll("style[data-dm-adopted]");
    for (let i = 0; i < existing.length; i += 1) {
      existing[i]!.remove();
    }
    for (let i = 0; i < cssList.length; i += 1) {
      const st = doc.createElement("style");
      st.setAttribute("data-dm-adopted", "1");
      st.textContent = rewriteCssToProxy(cssList[i]!);
      container.appendChild(st);
    }
  };

  const isBlockedRecord = (rec: Extract<MirrorNodeData, { t: 1 }>): boolean => {
    const tag = rec.tag.toLowerCase();
    if (BLOCKED_TAGS.has(tag)) return true;
    const attrs = rec.attrs;
    if (tag === "meta" && attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        const lowerK = k.toLowerCase();
        if (lowerK === "http-equiv") return true;
        if (lowerK === "name" && v.toLowerCase().trim() === "referrer") return true;
      }
    }
    if (tag === "link") {
      const rel = (attrs?.rel ?? attrs?.REL ?? "").toLowerCase().trim();
      const allowed =
        ALLOWED_LINK_RELS.has(rel) || rel.includes("stylesheet") || rel.includes("icon");
      if (!allowed) return true;
    }
    return false;
  };

  const buildNode = (rec: MirrorNodeData): Node | null => {
    if (rec.t === 3) {
      const textNode = doc.createTextNode(rec.v);
      idToNode.set(rec.id, textNode);
      nodeToId.set(textNode, rec.id);
      return textNode;
    }
    if (rec.t !== 1) return null;
    if (isBlockedRecord(rec)) return null;

    const tag = rec.tag.toLowerCase();
    let el: Element;
    try {
      if (tag === "iframe") {
        // Never create a real <iframe> in the mirror DOM; keep a benign placeholder box.
        el = doc.createElement("div");
        el.setAttribute("data-dm-placeholder", "iframe");
      } else {
        el = rec.ns ? doc.createElementNS(rec.ns, rec.tag) : doc.createElement(tag);
      }
    } catch {
      return null;
    }

    if (tag === "video") {
      el.setAttribute("data-dm-placeholder", "video");
    }

    idToNode.set(rec.id, el);
    nodeToId.set(el, rec.id);

    const attrs = rec.attrs;
    if (attrs) {
      // Set rel before href on <link> so the URL proxy filter sees rel.
      if (attrs.rel !== undefined) setSafeAttribute(el, "rel", attrs.rel);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === "rel") continue;
        if (tag === "iframe" && (k.toLowerCase() === "src" || k.toLowerCase() === "srcdoc"))
          continue;
        if (tag === "video" && (k.toLowerCase() === "src" || k.toLowerCase() === "autoplay"))
          continue;
        setSafeAttribute(el, k, v);
      }
    }

    if (tag === "style" && typeof rec.cssText === "string") {
      el.textContent = rewriteCssToProxy(rec.cssText);
      return el;
    }

    if (rec.shadowId !== undefined) {
      try {
        const sr = el.attachShadow({ mode: "open" });
        idToNode.set(rec.shadowId, sr);
        nodeToId.set(sr, rec.shadowId);
        if (rec.adoptedCss && rec.adoptedCss.length > 0) {
          syncAdoptedStyles(sr, rec.adoptedCss);
        }
      } catch {
        // Element does not support attachShadow; track shadowId so descendant ops skip cleanly.
        skippedIds.add(rec.shadowId);
        linkSkippedChild(rec.id, rec.shadowId);
      }
    }

    if (tag === "input") {
      const inputEl = el as HTMLInputElement;
      if (typeof rec.val === "string") inputEl.value = rec.val;
      if (typeof rec.chk === "boolean") inputEl.checked = rec.chk;
    } else if (tag === "textarea") {
      if (typeof rec.val === "string") (el as HTMLTextAreaElement).value = rec.val;
    } else if (tag === "select" && typeof rec.sel === "number") {
      (el as HTMLSelectElement).selectedIndex = rec.sel;
    } else if (tag === "canvas" && rec.canvasData) {
      paintCanvas(el as HTMLCanvasElement, rec.canvasData);
    }

    if (rec.scroll) {
      const [sl, st] = rec.scroll;
      queueMicrotask(() => {
        el.scrollLeft = sl;
        el.scrollTop = st;
      });
    }

    return el;
  };

  const applyAddOp = (op: MirrorAddOp): boolean => {
    if (skippedIds.has(op.parent)) {
      markSkipped(op.node, op.parent);
      return true;
    }
    const parent = idToNode.get(op.parent);
    if (!parent) return false;
    let node = idToNode.get(op.node.id);
    if (!node) {
      const built = buildNode(op.node);
      if (!built) {
        markSkipped(op.node, op.parent);
        return true; // Intentionally skipped/sanitized element is not a drift error.
      }
      node = built;
    }
    const ref = op.before !== null ? (idToNode.get(op.before) ?? null) : null;
    try {
      if (ref && ref.parentNode === parent) {
        parent.insertBefore(node, ref);
      } else {
        parent.appendChild(node);
      }
    } catch {
      return false;
    }
    return true;
  };

  const applySnapshot = (
    meta: MirrorSnapshotMeta,
    adds: ReadonlyArray<MirrorAddOp>,
  ): MirrorApplyResult => {
    try {
      pageBaseUrl = meta.baseURI || meta.url || "";
      idToNode = new Map<number, Node>();
      nodeToId = new WeakMap<Node, number>();
      skippedIds = new Set<number>();
      skippedChildren = new Map<number, Set<number>>();

      const html = doc.documentElement;
      if (!html) return { ok: false, reason: "no-document-element" };

      for (const attr of Array.from(html.attributes)) {
        html.removeAttribute(attr.name);
      }
      idToNode.set(meta.rootId, html);
      nodeToId.set(html, meta.rootId);
      for (const [k, v] of Object.entries(meta.rootAttrs)) {
        setSafeAttribute(html, k, v);
      }

      while (html.firstChild) html.removeChild(html.firstChild);

      for (let i = 0; i < adds.length; i += 1) {
        const op = adds[i]!;
        if (skippedIds.has(op.parent)) {
          markSkipped(op.node, op.parent);
          continue;
        }
        // During snapshot rebuild, if a parent was an intentionally skipped tag, skip its children cleanly.
        if (!idToNode.has(op.parent)) continue;
        applyAddOp(op);
      }

      if (!doc.head) {
        const head = doc.createElement("head");
        html.insertBefore(head, html.firstChild);
      }
      const refMeta = doc.createElement("meta");
      refMeta.setAttribute("name", "referrer");
      refMeta.setAttribute("content", "no-referrer");
      doc.head.insertBefore(refMeta, doc.head.firstChild);
      if (!doc.body) {
        html.appendChild(doc.createElement("body"));
      }

      syncAdoptedStyles(doc, meta.adoptedCss);

      if (win && meta.scroll) {
        options.onServerScrollApplied?.(null);
        win.scrollTo({ left: meta.scroll[0], top: meta.scroll[1], behavior: "instant" });
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: "snapshot-apply-error" };
    }
  };

  const applyOps = (ops: MirrorOps): MirrorApplyResult => {
    try {
      if (ops.url) pageBaseUrl = ops.url;

      if (ops.rm) {
        for (let i = 0; i < ops.rm.length; i += 1) {
          const id = ops.rm[i]!;
          const node = idToNode.get(id);
          if (node) {
            if (node.parentNode) node.parentNode.removeChild(node);
            purgeSubtree(node);
          } else if (skippedIds.has(id)) {
            purgeSkipped(id);
          }
        }
      }

      if (ops.add) {
        for (let i = 0; i < ops.add.length; i += 1) {
          const op = ops.add[i]!;
          if (skippedIds.has(op.parent)) {
            markSkipped(op.node, op.parent);
            continue;
          }
          if (!idToNode.has(op.parent)) {
            return { ok: false, reason: "missing-parent" };
          }
          if (!applyAddOp(op)) {
            return { ok: false, reason: "add-failed" };
          }
        }
      }

      if (ops.attr) {
        for (let i = 0; i < ops.attr.length; i += 1) {
          const [id, name, value] = ops.attr[i]!;
          const node = idToNode.get(id);
          if (!node || node.nodeType !== 1) continue;
          const el = node as Element;
          if (value === null) {
            const lower = name.toLowerCase();
            if (lower === "contenteditable") el.removeAttribute("data-dm-rich-editor");
            else if (!lower.startsWith("on") && !BLOCKED_ATTRS.has(lower)) el.removeAttribute(name);
          } else {
            setSafeAttribute(el, name, value);
          }
        }
      }

      if (ops.text) {
        for (let i = 0; i < ops.text.length; i += 1) {
          const [id, value] = ops.text[i]!;
          const node = idToNode.get(id);
          if (node && node.nodeType === 3) {
            node.nodeValue = value;
          }
        }
      }

      if (ops.css) {
        for (let i = 0; i < ops.css.length; i += 1) {
          const [id, cssText] = ops.css[i]!;
          const node = idToNode.get(id);
          if (node && node.nodeType === 1 && (node as Element).tagName.toLowerCase() === "style") {
            node.textContent = rewriteCssToProxy(cssText);
          }
        }
      }

      if (ops.adopted) {
        for (let i = 0; i < ops.adopted.length; i += 1) {
          const [scopeId, cssList] = ops.adopted[i]!;
          if (scopeId === 0) {
            syncAdoptedStyles(doc, cssList);
          } else {
            const sr = idToNode.get(scopeId);
            if (sr && sr.nodeType === 11) {
              syncAdoptedStyles(sr as ShadowRoot, cssList);
            }
          }
        }
      }

      if (ops.val) {
        for (let i = 0; i < ops.val.length; i += 1) {
          const [id, patch] = ops.val[i]!;
          if (options.isFocusedNode?.(id)) continue;
          const node = idToNode.get(id);
          if (!node || node.nodeType !== 1) continue;
          const el = node as Element;
          const tag = el.tagName.toLowerCase();
          if (tag === "input") {
            const inputEl = el as HTMLInputElement;
            if (typeof patch.value === "string" && inputEl.value !== patch.value) {
              inputEl.value = patch.value;
            }
            if (typeof patch.checked === "boolean" && inputEl.checked !== patch.checked) {
              inputEl.checked = patch.checked;
            }
          } else if (tag === "textarea") {
            const ta = el as HTMLTextAreaElement;
            if (typeof patch.value === "string" && ta.value !== patch.value) {
              ta.value = patch.value;
            }
          } else if (tag === "select" && typeof patch.selectedIndex === "number") {
            const sel = el as HTMLSelectElement;
            if (sel.selectedIndex !== patch.selectedIndex) {
              sel.selectedIndex = patch.selectedIndex;
            }
          }
        }
      }

      if (ops.canvas) {
        for (let i = 0; i < ops.canvas.length; i += 1) {
          const [id, dataUrl] = ops.canvas[i]!;
          const node = idToNode.get(id);
          if (node && node.nodeType === 1 && (node as Element).tagName.toLowerCase() === "canvas") {
            paintCanvas(node as HTMLCanvasElement, dataUrl);
          }
        }
      }

      return { ok: true };
    } catch {
      return { ok: false, reason: "ops-apply-error" };
    }
  };

  const applyServerScroll = (nodeId: number, left: number, top: number) => {
    if (nodeId === 0) {
      if (!win) return;
      options.onServerScrollApplied?.(null);
      win.scrollTo({ left, top, behavior: "instant" });
      return;
    }
    const node = idToNode.get(nodeId);
    if (node && node.nodeType === 1) {
      const el = node as Element;
      options.onServerScrollApplied?.(el);
      el.scrollLeft = left;
      el.scrollTop = top;
    }
  };

  const reset = () => {
    idToNode = new Map<number, Node>();
    nodeToId = new WeakMap<Node, number>();
    skippedIds = new Set<number>();
    skippedChildren = new Map<number, Set<number>>();
    pageBaseUrl = "";
  };

  return {
    get idToNode() {
      return idToNode;
    },
    getNodeId: (node) => nodeToId.get(node),
    applySnapshot,
    applyOps,
    applyServerScroll,
    reset,
  };
}
