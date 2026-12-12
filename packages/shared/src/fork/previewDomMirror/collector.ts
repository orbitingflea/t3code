// oxlint-disable effecttsgo/global-date, effecttsgo/global-random, effecttsgo/global-timers -- Injected into Chromium's isolated world without an Effect runtime.
import type { MirrorVerdictReason } from "@t3tools/contracts/fork/previewDomMirror";

export const COLLECTOR_WORLD_NAME = "t3-preview-mirror";
export const COLLECTOR_BINDING_NAME = "__t3MirrorSend";
export const COLLECTOR_GLOBAL_API = "__t3MirrorApi";
export const DEFAULT_SNAPSHOT_CHUNK_BYTES = 256 * 1024;

export interface CollectorConfig {
  readonly bindingName: string;
  readonly apiKey: string;
  readonly chunkMaxBytes?: number;
  readonly allowSubframe?: boolean;
  readonly onMessage?: (raw: string) => void;
}

export interface CollectorResolvePointResult {
  readonly x: number;
  readonly y: number;
}

export interface CollectorValueSyncPayload {
  readonly value?: string;
  readonly checked?: boolean;
  readonly selectedIndex?: number;
  readonly selStart?: number;
  readonly selEnd?: number;
}

export interface CollectorHandle {
  readonly token: string;
  readonly requestSnapshot: (reqId?: string) => boolean;
  readonly setObserving: (observing: boolean) => void;
  readonly setScroll: (nodeId: number, left: number, top: number, viewerId?: string) => boolean;
  readonly syncValue: (nodeId: number, payload: CollectorValueSyncPayload) => boolean;
  readonly focusNode: (nodeId: number) => boolean;
  readonly resolvePoint: (
    nodeId: number,
    rectIndex: number | null,
    fx: number,
    fy: number,
    scrollIfOffscreen: boolean,
  ) => CollectorResolvePointResult | null;
  readonly evaluateNow: () => void;
  readonly dispose: () => void;
}

export type CollectorHeader =
  | { readonly k: "doc"; readonly tok: string }
  | {
      readonly k: "verdict";
      readonly tok: string;
      readonly mode: "dom" | "stream";
      readonly reason?: MirrorVerdictReason;
      readonly nav?: boolean;
    }
  | {
      readonly k: "snap";
      readonly tok: string;
      readonly asOf: number;
      readonly part: number;
      readonly last: boolean;
      readonly reqId?: string;
    }
  | {
      readonly k: "ops";
      readonly tok: string;
      readonly s: number;
    }
  | {
      readonly k: "scroll";
      readonly tok: string;
      readonly node: number;
      readonly left: number;
      readonly top: number;
      readonly origin: string | null;
    }
  | {
      readonly k: "focus";
      readonly tok: string;
      readonly node: number | null;
      readonly kind: "native" | "rich" | "none";
    };

export interface ParsedCollectorEnvelope {
  readonly header: CollectorHeader;
  readonly body: string | null;
}

export function parseCollectorEnvelope(raw: string): ParsedCollectorEnvelope | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  const nl = raw.indexOf("\n");
  const headerStr = nl === -1 ? raw : raw.slice(0, nl);
  const body = nl === -1 ? null : raw.slice(nl + 1);
  try {
    const header = JSON.parse(headerStr) as CollectorHeader;
    if (!header || typeof header !== "object" || typeof header.k !== "string") return null;
    return { header, body };
  } catch {
    return null;
  }
}

export function buildCollectorInjectionScript(config: Omit<CollectorConfig, "onMessage">): string {
  return `(${collectorMain.toString()})(${JSON.stringify(config)})`;
}

// Structural browser DOM types so collector.ts typechecks under both DOM and non-DOM tsconfigs.
interface DomRectLike {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

interface DomCssRuleLike {
  readonly cssText: string;
}

interface DomStyleSheetLike {
  readonly href?: string | null;
  readonly cssRules?: ArrayLike<DomCssRuleLike> | null;
}

interface DomAttrLike {
  readonly name: string;
  readonly value: string;
}

interface DomNodeLike {
  readonly nodeType: number;
  readonly nodeValue: string | null;
  readonly isConnected: boolean;
  readonly firstChild: DomNodeLike | null;
  readonly nextSibling: DomNodeLike | null;
  readonly parentNode: DomNodeLike | null;
  readonly parentElement: DomElementLike | null;
  readonly textContent: string | null;
}

interface DomShadowRootLike extends DomNodeLike {
  readonly host: DomElementLike | null;
  readonly adoptedStyleSheets?: ReadonlyArray<DomStyleSheetLike>;
}

interface DomElementLike extends DomNodeLike {
  readonly tagName: string;
  readonly namespaceURI: string | null;
  readonly attributes: ArrayLike<DomAttrLike>;
  readonly shadowRoot: DomShadowRootLike | null;
  readonly isContentEditable?: boolean;
  readonly sheet?: DomStyleSheetLike | null;
  readonly width?: number;
  readonly height?: number;
  scrollLeft: number;
  scrollTop: number;
  type?: string;
  value?: string;
  checked?: boolean;
  selectedIndex?: number;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  getBoundingClientRect: () => DomRectLike;
  getClientRects: () => ArrayLike<DomRectLike>;
  scrollIntoView: (opts: { block: string; inline: string; behavior: string }) => void;
  focus?: (opts?: { preventScroll?: boolean }) => void;
  setSelectionRange?: (start: number, end: number) => void;
  toDataURL?: (type: string) => string;
  dispatchEvent: (event: unknown) => boolean;
}

interface DomDocumentLike extends DomNodeLike {
  readonly contentType?: string;
  readonly documentElement: DomElementLike | null;
  readonly body: DomElementLike | null;
  readonly activeElement: DomElementLike | null;
  readonly baseURI: string;
  readonly title: string;
  readonly readyState: string;
  readonly adoptedStyleSheets?: ReadonlyArray<DomStyleSheetLike>;
  querySelectorAll: (selector: string) => ArrayLike<DomElementLike>;
  addEventListener: (
    type: string,
    listener: (event: unknown) => void,
    options?: boolean | { once?: boolean },
  ) => void;
}

interface DomWindowLike {
  readonly top: unknown;
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly scrollX: number;
  readonly scrollY: number;
  scrollTo: (opts: { left: number; top: number; behavior: string }) => void;
  addEventListener: (type: string, listener: (event: unknown) => void, capture?: boolean) => void;
  removeEventListener: (
    type: string,
    listener: (event: unknown) => void,
    capture?: boolean,
  ) => void;
}

interface DomMutationRecordLike {
  readonly type: string;
  readonly target: DomNodeLike;
  readonly addedNodes: ArrayLike<DomNodeLike>;
  readonly removedNodes: ArrayLike<DomNodeLike>;
  readonly attributeName: string | null;
}

interface DomMutationObserverLike {
  observe: (
    target: DomNodeLike,
    options: { childList: boolean; subtree: boolean; attributes: boolean; characterData: boolean },
  ) => void;
  disconnect: () => void;
}

interface DomGlobalScope {
  readonly window?: DomWindowLike;
  readonly document?: DomDocumentLike;
  readonly location?: { readonly href: string };
  readonly MutationObserver?: new (
    cb: (records: ReadonlyArray<DomMutationRecordLike>) => void,
  ) => DomMutationObserverLike;
  readonly Event?: new (type: string, init?: { bubbles?: boolean; composed?: boolean }) => unknown;
  readonly HTMLInputElement?: { readonly prototype: object };
  readonly HTMLTextAreaElement?: { readonly prototype: object };
  [key: string]: unknown;
}

/**
 * Self-contained DOM mirror collector injected into the CDP isolated world.
 * Must have zero external imports or outer closures so `.toString()` is valid standalone JS.
 */
export function collectorMain(config: CollectorConfig): CollectorHandle | null {
  const g = globalThis as unknown as DomGlobalScope;
  const win = g.window;
  const doc = g.document;
  const loc = g.location;
  const MutationObserverCtor = g.MutationObserver;
  const EventCtor = g.Event;
  if (!win || !doc || !loc || !MutationObserverCtor) return null;
  if (!config.allowSubframe && win !== win.top) return null;

  const existing = g[config.apiKey] as CollectorHandle | undefined;
  if (existing && typeof existing.requestSnapshot === "function") {
    return existing;
  }

  const chunkMaxBytes =
    typeof config.chunkMaxBytes === "number" && config.chunkMaxBytes >= 16_384
      ? config.chunkMaxBytes
      : 256 * 1024;

  const SKIP_TAGS = new Set([
    "SCRIPT",
    "NOSCRIPT",
    "BASE",
    "OBJECT",
    "EMBED",
    "APPLET",
    "FRAME",
    "FRAMESET",
    "PORTAL",
  ]);
  const URL_ATTRS = new Set(["src", "poster", "href", "xlink:href", "action"]);
  const BLOCKED_LINK_RELS = new Set([
    "modulepreload",
    "compression-dictionary",
    "manifest",
    "preconnect",
    "dns-prefetch",
    "prefetch",
    "prerender",
  ]);
  const MAX_CANVAS_SNAPSHOT_PIXELS = 400_000;
  const MAX_NODES = 30_000;
  const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
  const MAX_TREE_DEPTH = 90;

  const VIDEO_MIN_W = 60;
  const VIDEO_MIN_H = 40;
  const VIDEO_AREA_PX = 40_000;
  const CANVAS_MIN_W = 120;
  const CANVAS_MIN_H = 80;
  const CANVAS_VP_RATIO = 0.14;
  const IFRAME_MIN_W = 200;
  const IFRAME_MIN_H = 150;
  const IFRAME_VP_RATIO = 0.25;
  const CHURN_HIGH_PER_SEC = 450;
  const CHURN_SPIKE_PER_SEC = 1200;
  const CHURN_CLEAN_PER_SEC = 150;
  const CHURN_HIGH_CONSECUTIVE = 2;
  const CHURN_CLEAN_CONSECUTIVE = 4;

  const makeToken = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  let docToken = makeToken();
  let seq = 0;
  let nextId = 1;
  let nodeToId = new WeakMap<DomNodeLike, number>();
  const idToNode = new Map<number, DomNodeLike>();
  let observedRoots = new WeakSet<DomNodeLike>();
  const trackedStyles = new Set<DomElementLike>();
  const styleFingerprints = new Map<
    DomElementLike,
    { len: number; first: string; last: string; hash: number }
  >();
  const trackedShadows = new Set<DomShadowRootLike>();
  const adoptedFingerprints = new Map<DomDocumentLike | DomShadowRootLike, string>();

  let observing = true;
  let disposed = false;
  let snapshotTaken = false;
  let pendingRecords: DomMutationRecordLike[] = [];
  const pendingValueIds = new Set<number>();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let cssPollTimer: ReturnType<typeof setInterval> | null = null;
  let complexityTimer: ReturnType<typeof setInterval> | null = null;
  let lastFullCssHashAt = 0;

  let mutWindowCount = 0;
  let lastComplexityAt = Date.now();
  let churnActive = false;
  let churnHighSamples = 0;
  let churnCleanSamples = 0;
  let lastInteractionAt = 0;
  let lastUrl = loc.href;
  let lastVerdictKey = "";

  const recentClientScrolls = new Map<
    DomNodeLike | null,
    { left: number; top: number; viewerId: string; at: number }
  >();
  const scrollEmitTimers = new Map<DomNodeLike | null, ReturnType<typeof setTimeout>>();

  function sendRaw(header: Record<string, unknown>, body?: string | null): void {
    if (disposed) return;
    const payload =
      body !== undefined && body !== null
        ? `${JSON.stringify(header)}\n${body}`
        : JSON.stringify(header);
    try {
      if (typeof config.onMessage === "function") {
        config.onMessage(payload);
        return;
      }
      const binding = g[config.bindingName];
      if (typeof binding === "function") {
        (binding as (data: string) => void)(payload);
      }
    } catch {
      // Binding detached during unload.
    }
  }

  function isHtmlDocument(): boolean {
    if (doc!.contentType === "application/pdf") return false;
    const root = doc!.documentElement;
    if (!root) return true;
    return root.namespaceURI === "http://www.w3.org/1999/xhtml";
  }

  function isSkippedElement(el: DomElementLike): boolean {
    const tag = el.tagName.toUpperCase();
    if (SKIP_TAGS.has(tag)) return true;
    if (tag === "META") {
      const he = (el.getAttribute("http-equiv") || "").toLowerCase();
      if (he === "content-security-policy" || he === "refresh") return true;
      const name = (el.getAttribute("name") || "").toLowerCase().trim();
      if (name === "referrer") return true;
    }
    if (tag === "LINK") {
      const rel = (el.getAttribute("rel") || "").toLowerCase().trim();
      const asAttr = (el.getAttribute("as") || "").toLowerCase().trim();
      if (BLOCKED_LINK_RELS.has(rel)) return true;
      if (rel === "preload" && asAttr === "script") return true;
    }
    return false;
  }

  function shouldSerialize(node: DomNodeLike | null): boolean {
    if (!node) return false;
    if (node.nodeType === 1) return !isSkippedElement(node as DomElementLike);
    if (node.nodeType === 3) return true;
    return false;
  }

  function getId(node: DomNodeLike): number {
    let id = nodeToId.get(node);
    if (!id) {
      id = nextId++;
      nodeToId.set(node, id);
      idToNode.set(id, node);
    }
    return id;
  }

  function purgeSubtree(node: DomNodeLike): void {
    const id = nodeToId.get(node);
    if (id !== undefined) {
      idToNode.delete(id);
      nodeToId.delete(node);
    }
    if (node.nodeType === 1) {
      const el = node as DomElementLike;
      if (el.tagName.toUpperCase() === "STYLE") {
        trackedStyles.delete(el);
        styleFingerprints.delete(el);
      }
      if (el.shadowRoot) {
        const sr = el.shadowRoot;
        trackedShadows.delete(sr);
        adoptedFingerprints.delete(sr);
        const srId = nodeToId.get(sr);
        if (srId !== undefined) {
          idToNode.delete(srId);
          nodeToId.delete(sr);
        }
        for (let c = sr.firstChild; c; c = c.nextSibling) {
          purgeSubtree(c);
        }
      }
    }
    for (let c = node.firstChild; c; c = c.nextSibling) {
      purgeSubtree(c);
    }
  }

  function resolveUrl(raw: string, base?: string): string {
    if (!raw) return raw;
    const trimmed = raw.trim();
    if (
      !trimmed ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("data:") ||
      trimmed.startsWith("blob:") ||
      trimmed.startsWith("mailto:") ||
      trimmed.startsWith("tel:")
    ) {
      return trimmed;
    }
    if (/^javascript:/i.test(trimmed)) return "";
    try {
      return new URL(trimmed, base || doc!.baseURI).href;
    } catch {
      return trimmed;
    }
  }

  function resolveSrcset(srcset: string, base?: string): string {
    if (!srcset) return srcset;
    return srcset
      .split(",")
      .map((part) => {
        const trimmed = part.trim();
        if (!trimmed) return "";
        const m = /^(\S+)(\s+.*)?$/.exec(trimmed);
        if (!m) return trimmed;
        return resolveUrl(m[1]!, base) + (m[2] || "");
      })
      .filter(Boolean)
      .join(", ");
  }

  function resolveCssUrlsInCollector(cssText: string, base?: string): string {
    if (!cssText) return cssText;
    const lower = cssText.toLowerCase();
    if (!lower.includes("url(") && !lower.includes("@import") && !lower.includes("image-set(")) {
      return cssText;
    }
    const baseHref = base || doc!.baseURI;
    let out = cssText.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, _q, rawUrl: string) => {
      const u = rawUrl.trim();
      if (!u || u.startsWith("data:") || u.startsWith("#") || u.startsWith("blob:")) return match;
      const abs = resolveUrl(u, baseHref);
      return abs ? `url("${abs.replaceAll('"', '\\"')}")` : match;
    });
    out = out.replace(
      /@import\s+(?:url\(\s*)?(['"])([^'"]+)\1\s*\)?/gi,
      (_match, _q, rawUrl: string) => {
        const abs = resolveUrl(rawUrl.trim(), baseHref);
        return `@import url("${abs.replaceAll('"', '\\"')}")`;
      },
    );
    return out;
  }

  function hashString(input: string): number {
    let h = 2166136261;
    for (let i = 0; i < input.length; i += 1) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function readStyleSheetText(sheet: DomStyleSheetLike | null | undefined): string | null {
    if (!sheet) return null;
    try {
      const rules = sheet.cssRules;
      if (!rules) return null;
      let out = "";
      for (let i = 0; i < rules.length; i += 1) {
        out += `${rules[i]!.cssText}\n`;
      }
      return resolveCssUrlsInCollector(out, sheet.href || doc!.baseURI);
    } catch {
      return null;
    }
  }

  function getStyleElementCss(el: DomElementLike): string {
    const cssom = readStyleSheetText(el.sheet);
    if (cssom !== null && cssom.trim().length > 0) return cssom;
    return resolveCssUrlsInCollector(el.textContent || "", doc!.baseURI);
  }

  function recordStyleFingerprint(el: DomElementLike): void {
    trackedStyles.add(el);
    try {
      const rules = el.sheet?.cssRules;
      if (!rules) {
        const txt = el.textContent || "";
        styleFingerprints.set(el, {
          len: -1,
          first: txt.slice(0, 64),
          last: txt.slice(-64),
          hash: hashString(txt),
        });
        return;
      }
      const len = rules.length;
      const first = len > 0 ? rules[0]!.cssText : "";
      const last = len > 0 ? rules[len - 1]!.cssText : "";
      let h = 2166136261;
      for (let i = 0; i < len; i += 1) {
        const t = rules[i]!.cssText;
        h ^= t.length;
        h = Math.imul(h, 16777619);
        if (t.length > 0) {
          h ^= t.charCodeAt(0) ^ t.charCodeAt(t.length - 1);
          h = Math.imul(h, 16777619);
        }
      }
      styleFingerprints.set(el, { len, first, last, hash: h >>> 0 });
    } catch {
      // Cross-origin or inaccessible sheet.
    }
  }

  function getAdoptedCssList(root: DomDocumentLike | DomShadowRootLike): string[] {
    const sheets = root.adoptedStyleSheets;
    if (!sheets || sheets.length === 0) return [];
    const list: string[] = [];
    for (let i = 0; i < sheets.length; i += 1) {
      const text = readStyleSheetText(sheets[i]!);
      if (text) list.push(text);
    }
    return list;
  }

  function computeAdoptedSignature(
    root: DomDocumentLike | DomShadowRootLike,
    fullHash: boolean,
  ): string {
    const sheets = root.adoptedStyleSheets;
    if (!sheets || sheets.length === 0) return "0";
    const parts: string[] = [String(sheets.length)];
    for (let i = 0; i < sheets.length; i += 1) {
      try {
        const rules = sheets[i]!.cssRules;
        if (!rules) {
          parts.push("x");
          continue;
        }
        const len = rules.length;
        const first = len > 0 ? rules[0]!.cssText : "";
        const last = len > 0 ? rules[len - 1]!.cssText : "";
        if (fullHash) {
          let all = "";
          for (let j = 0; j < len; j += 1) all += rules[j]!.cssText;
          parts.push(`${len}:${hashString(all)}`);
        } else {
          parts.push(`${len}:${hashString(first)}:${hashString(last)}`);
        }
      } catch {
        parts.push("x");
      }
    }
    return parts.join("|");
  }

  function serializeAttributes(el: DomElementLike): Record<string, string> {
    const attrs: Record<string, string> = {};
    const tag = el.tagName.toUpperCase();
    const isPassword = tag === "INPUT" && (el.type || "").toLowerCase() === "password";

    for (let i = 0; i < el.attributes.length; i += 1) {
      const attr = el.attributes[i]!;
      const name = attr.name;
      const lower = name.toLowerCase();
      if (lower.startsWith("on")) continue;
      if (lower === "integrity" || lower === "nonce" || lower === "crossorigin") continue;
      if (isPassword && lower === "value") continue;
      if (lower === "contenteditable") {
        attrs["data-dm-rich-editor"] = "1";
        continue;
      }
      let val = attr.value;
      if (lower === "style") {
        val = resolveCssUrlsInCollector(val, doc!.baseURI);
      } else if (lower === "srcset") {
        val = resolveSrcset(val, doc!.baseURI);
      } else if (URL_ATTRS.has(lower)) {
        if (lower === "href" && tag === "A" && /^javascript:/i.test(val.trim())) {
          val = "#";
        } else {
          val = resolveUrl(val, doc!.baseURI);
        }
      }
      attrs[name] = val;
    }

    if (tag === "IFRAME") {
      delete attrs.src;
      delete attrs.srcdoc;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && !(attrs.style || "").includes("width")) {
        attrs.style = `${attrs.style ? `${attrs.style};` : ""}min-width:${Math.round(rect.width)}px;min-height:${Math.round(rect.height)}px;background:rgba(128,128,128,0.08);`;
      }
      attrs["data-dm-iframe"] = "1";
    }
    return attrs;
  }

  function snapshotCanvas(el: DomElementLike): string | undefined {
    try {
      const w = el.width ?? 0;
      const h = el.height ?? 0;
      if (!w || !h || w * h > MAX_CANVAS_SNAPSHOT_PIXELS) return undefined;
      return el.toDataURL?.("image/png");
    } catch {
      return undefined;
    }
  }

  function serializeSingleNode(node: DomNodeLike): Record<string, unknown> | null {
    if (!shouldSerialize(node)) return null;
    const id = getId(node);
    if (node.nodeType === 3) {
      return { id, t: 3, v: node.nodeValue || "" };
    }
    if (node.nodeType !== 1) return null;

    const el = node as DomElementLike;
    const tag = el.tagName.toUpperCase();
    const out: Record<string, unknown> = {
      id,
      t: 1,
      tag: tag.toLowerCase(),
      attrs: serializeAttributes(el),
    };
    if (el.namespaceURI && el.namespaceURI !== "http://www.w3.org/1999/xhtml") {
      out.ns = el.namespaceURI;
    }

    if (tag === "STYLE") {
      out.cssText = getStyleElementCss(el);
      recordStyleFingerprint(el);
      return out;
    }

    if (tag === "INPUT") {
      const inputType = (el.type || "").toLowerCase();
      if (inputType !== "password") {
        out.val = el.value ?? "";
      }
      if (inputType === "checkbox" || inputType === "radio") {
        out.chk = Boolean(el.checked);
      }
    } else if (tag === "TEXTAREA") {
      out.val = el.value ?? "";
    } else if (tag === "SELECT") {
      out.sel = el.selectedIndex ?? -1;
    } else if (tag === "CANVAS") {
      const data = snapshotCanvas(el);
      if (data) out.canvasData = data;
    }

    if (el.scrollLeft || el.scrollTop) {
      out.scroll = [Math.round(el.scrollLeft), Math.round(el.scrollTop)];
    }

    if (el.shadowRoot) {
      const sr = el.shadowRoot;
      observeRoot(sr);
      trackedShadows.add(sr);
      out.shadowId = getId(sr);
      const adopted = getAdoptedCssList(sr);
      if (adopted.length > 0) out.adoptedCss = adopted;
      adoptedFingerprints.set(sr, computeAdoptedSignature(sr, false));
    }

    return out;
  }

  function appendSubtreeOps(
    node: DomNodeLike,
    parentId: number,
    beforeId: number | null,
    ops: Array<{ parent: number; before: number | null; node: Record<string, unknown> }>,
    depth: number,
    nodeLimit: { count: number; exceeded: boolean },
  ): void {
    if (depth > MAX_TREE_DEPTH || nodeLimit.exceeded) return;
    const serialized = serializeSingleNode(node);
    if (!serialized) return;
    nodeLimit.count += 1;
    if (nodeLimit.count > MAX_NODES) {
      nodeLimit.exceeded = true;
      return;
    }
    ops.push({ parent: parentId, before: beforeId, node: serialized });

    if (node.nodeType !== 1) return;
    const el = node as DomElementLike;
    const tag = el.tagName.toUpperCase();
    if (tag === "STYLE" || tag === "IFRAME") return;

    const elId = serialized.id as number;
    if (el.shadowRoot) {
      const srId = serialized.shadowId as number;
      for (let c = el.shadowRoot.firstChild; c; c = c.nextSibling) {
        appendSubtreeOps(c, srId, null, ops, depth + 1, nodeLimit);
        if (nodeLimit.exceeded) return;
      }
    }
    for (let c = el.firstChild; c; c = c.nextSibling) {
      appendSubtreeOps(c, elId, null, ops, depth + 1, nodeLimit);
      if (nodeLimit.exceeded) return;
    }
  }

  function nextSerializedSiblingId(node: DomNodeLike): number | null {
    let sib = node.nextSibling;
    while (sib) {
      if (shouldSerialize(sib)) {
        const sid = nodeToId.get(sib);
        if (sid !== undefined) return sid;
      }
      sib = sib.nextSibling;
    }
    return null;
  }

  function isRichEditorElement(el: DomElementLike | null): boolean {
    if (!el) return false;
    if (el.isContentEditable) return true;
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (role === "textbox" && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") {
      return el.hasAttribute("contenteditable");
    }
    return false;
  }

  function classifyFocus(): { node: number | null; kind: "native" | "rich" | "none" } {
    const active = doc!.activeElement;
    if (!active || active === doc!.body || active === doc!.documentElement) {
      return { node: null, kind: "none" };
    }
    const id = nodeToId.get(active) ?? null;
    if (isRichEditorElement(active)) {
      return { node: id, kind: "rich" };
    }
    const tag = active.tagName.toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      return { node: id, kind: "native" };
    }
    return { node: id, kind: "none" };
  }

  function emitVerdict(mode: "dom" | "stream", reason?: MirrorVerdictReason, nav?: boolean): void {
    const key = `${mode}:${reason ?? ""}`;
    if (!nav && key === lastVerdictKey) return;
    lastVerdictKey = key;
    sendRaw({
      k: "verdict",
      tok: docToken,
      mode,
      ...(reason ? { reason } : {}),
      ...(nav ? { nav: true } : {}),
    });
  }

  function evaluateComplexityNow(navigated = false): void {
    try {
      if (!isHtmlDocument()) {
        emitVerdict("stream", "not-html", navigated);
        return;
      }

      const now = Date.now();
      const elapsedSec = Math.max(0.25, (now - lastComplexityAt) / 1000);
      const mutPerSec = Math.round(mutWindowCount / elapsedSec);
      mutWindowCount = 0;
      lastComplexityAt = now;

      if (navigated) {
        churnActive = false;
        churnHighSamples = 0;
        churnCleanSamples = 0;
      }

      const interactionBusy = now - lastInteractionAt < 1200;
      if (mutPerSec > CHURN_SPIKE_PER_SEC) {
        churnActive = true;
        churnHighSamples = CHURN_HIGH_CONSECUTIVE;
        churnCleanSamples = 0;
      } else if (mutPerSec > CHURN_HIGH_PER_SEC) {
        churnHighSamples += 1;
        churnCleanSamples = 0;
        if (churnHighSamples >= CHURN_HIGH_CONSECUTIVE) {
          churnActive = true;
        }
      } else {
        churnHighSamples = 0;
        if (churnActive) {
          if (mutPerSec < CHURN_CLEAN_PER_SEC && !interactionBusy) {
            churnCleanSamples += 1;
            if (churnCleanSamples >= CHURN_CLEAN_CONSECUTIVE) {
              churnActive = false;
              churnCleanSamples = 0;
            }
          } else {
            churnCleanSamples = 0;
          }
        }
      }

      if (idToNode.size > MAX_NODES) {
        emitVerdict("stream", "too-large", navigated);
        return;
      }

      const focus = classifyFocus();
      if (focus.kind === "rich") {
        emitVerdict("stream", "rich-editor", navigated);
        return;
      }

      const vw = win!.innerWidth || 1280;
      const vh = win!.innerHeight || 800;
      const vpArea = Math.max(1, vw * vh);

      let videoArea = 0;
      let videoCount = 0;
      const videos = doc!.querySelectorAll("video");
      for (let i = 0; i < videos.length; i += 1) {
        const r = videos[i]!.getBoundingClientRect();
        if (r.width >= VIDEO_MIN_W && r.height >= VIDEO_MIN_H && r.bottom > 0 && r.top < vh) {
          videoCount += 1;
          videoArea += r.width * r.height;
        }
      }
      if (videoCount > 0 && videoArea > VIDEO_AREA_PX) {
        emitVerdict("stream", "video", navigated);
        return;
      }

      let canvasArea = 0;
      let canvasCount = 0;
      const canvases = doc!.querySelectorAll("canvas");
      for (let i = 0; i < canvases.length; i += 1) {
        const r = canvases[i]!.getBoundingClientRect();
        if (r.width >= CANVAS_MIN_W && r.height >= CANVAS_MIN_H && r.bottom > 0 && r.top < vh) {
          canvasCount += 1;
          canvasArea += r.width * r.height;
        }
      }
      if (canvasCount > 0 && canvasArea > vpArea * CANVAS_VP_RATIO) {
        emitVerdict("stream", "canvas", navigated);
        return;
      }

      let iframeArea = 0;
      let iframeCount = 0;
      const iframes = doc!.querySelectorAll("iframe");
      for (let i = 0; i < iframes.length; i += 1) {
        const r = iframes[i]!.getBoundingClientRect();
        if (r.width >= IFRAME_MIN_W && r.height >= IFRAME_MIN_H && r.bottom > 0 && r.top < vh) {
          iframeCount += 1;
          iframeArea += r.width * r.height;
        }
      }
      if (iframeCount > 0 && iframeArea > vpArea * IFRAME_VP_RATIO) {
        emitVerdict("stream", "frame", navigated);
        return;
      }

      if (churnActive) {
        emitVerdict("stream", "churn", navigated);
        return;
      }

      emitVerdict("dom", undefined, navigated);
    } catch {
      emitVerdict("stream", "collector-error", navigated);
    }
  }

  function checkSameDocumentUrlChange(): void {
    const href = loc!.href;
    if (href !== lastUrl) {
      lastUrl = href;
      evaluateComplexityNow(true);
    }
  }

  function emitSnapshot(reqId?: string): boolean {
    try {
      if (!isHtmlDocument()) {
        emitVerdict("stream", "not-html");
        return false;
      }
      const html = doc!.documentElement;
      if (!html) return false;

      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      pendingRecords = [];
      pendingValueIds.clear();

      const rebuildIds = !snapshotTaken;
      if (rebuildIds) {
        nodeToId = new WeakMap<DomNodeLike, number>();
        idToNode.clear();
        trackedStyles.clear();
        styleFingerprints.clear();
        trackedShadows.clear();
        adoptedFingerprints.clear();
        nextId = 1;
      }

      const rootId = getId(html);
      const rootAttrs = serializeAttributes(html);
      const docAdopted = getAdoptedCssList(doc!);
      adoptedFingerprints.set(doc!, computeAdoptedSignature(doc!, false));

      const allOps: Array<{
        parent: number;
        before: number | null;
        node: Record<string, unknown>;
      }> = [];
      const limit = { count: 1, exceeded: false };
      for (let c = html.firstChild; c; c = c.nextSibling) {
        appendSubtreeOps(c, rootId, null, allOps, 1, limit);
        if (limit.exceeded) break;
      }

      if (limit.exceeded) {
        emitVerdict("stream", "too-large");
        return false;
      }

      const meta = {
        url: loc!.href,
        baseURI: doc!.baseURI,
        title: doc!.title || "",
        rootId,
        rootAttrs,
        adoptedCss: docAdopted,
        scroll: [Math.round(win!.scrollX || 0), Math.round(win!.scrollY || 0)],
        viewport: { width: win!.innerWidth, height: win!.innerHeight },
      };

      const metaBytes = JSON.stringify(meta).length;
      let totalBytes = metaBytes;
      const chunks: Array<{ meta?: typeof meta; add: typeof allOps }> = [];
      let currentAdd: typeof allOps = [];
      let currentBytes = metaBytes + 32;
      let includeMeta = true;

      for (let i = 0; i < allOps.length; i += 1) {
        const op = allOps[i]!;
        const opLen = JSON.stringify(op).length + 1;
        totalBytes += opLen;
        if (totalBytes > MAX_SNAPSHOT_BYTES) {
          emitVerdict("stream", "too-large");
          return false;
        }
        if (currentAdd.length > 0 && currentBytes + opLen > chunkMaxBytes) {
          chunks.push(includeMeta ? { meta, add: currentAdd } : { add: currentAdd });
          includeMeta = false;
          currentAdd = [];
          currentBytes = 16;
        }
        currentAdd.push(op);
        currentBytes += opLen;
      }
      chunks.push(includeMeta ? { meta, add: currentAdd } : { add: currentAdd });

      const asOf = seq;
      snapshotTaken = true;
      for (let part = 0; part < chunks.length; part += 1) {
        sendRaw(
          {
            k: "snap",
            tok: docToken,
            asOf,
            part,
            last: part === chunks.length - 1,
            ...(reqId ? { reqId } : {}),
          },
          JSON.stringify(chunks[part]!),
        );
      }

      evaluateComplexityNow(false);
      return true;
    } catch {
      emitVerdict("stream", "collector-error");
      return false;
    }
  }

  function pollCssChanges(
    cssOut: Array<[number, string]>,
    adoptedOut: Array<[number, string[]]>,
  ): void {
    const now = Date.now();
    const doFullHash = now - lastFullCssHashAt >= 1000;
    const deadline = doFullHash ? now + 4 : 0;
    if (doFullHash) lastFullCssHashAt = now;

    for (const styleEl of trackedStyles) {
      if (!styleEl.isConnected) {
        trackedStyles.delete(styleEl);
        styleFingerprints.delete(styleEl);
        continue;
      }
      const id = nodeToId.get(styleEl);
      if (id === undefined) continue;
      const prev = styleFingerprints.get(styleEl);
      try {
        const rules = styleEl.sheet?.cssRules;
        if (!rules) {
          const txt = styleEl.textContent || "";
          const h = hashString(txt);
          if (!prev || prev.hash !== h) {
            styleFingerprints.set(styleEl, {
              len: -1,
              first: txt.slice(0, 64),
              last: txt.slice(-64),
              hash: h,
            });
            cssOut.push([id, getStyleElementCss(styleEl)]);
          }
          continue;
        }
        const len = rules.length;
        const first = len > 0 ? rules[0]!.cssText : "";
        const last = len > 0 ? rules[len - 1]!.cssText : "";
        let changed = !prev || prev.len !== len || prev.first !== first || prev.last !== last;
        let nextHash = prev ? prev.hash : 0;
        if (!changed && doFullHash && Date.now() <= deadline) {
          let h = 2166136261;
          for (let i = 0; i < len; i += 1) {
            const t = rules[i]!.cssText;
            h = hashString(`${h}:${t}`);
          }
          nextHash = h;
          if (!prev || prev.hash !== nextHash) changed = true;
        }
        if (changed) {
          recordStyleFingerprint(styleEl);
          if (doFullHash) {
            const updated = styleFingerprints.get(styleEl);
            if (updated) updated.hash = nextHash;
          }
          cssOut.push([id, getStyleElementCss(styleEl)]);
        }
      } catch {
        // ignore
      }
    }

    const docSig = computeAdoptedSignature(doc!, doFullHash && Date.now() <= deadline);
    if (adoptedFingerprints.get(doc!) !== docSig) {
      adoptedFingerprints.set(doc!, docSig);
      adoptedOut.push([0, getAdoptedCssList(doc!)]);
    }

    for (const sr of trackedShadows) {
      if (!sr.host || !sr.host.isConnected) {
        trackedShadows.delete(sr);
        adoptedFingerprints.delete(sr);
        continue;
      }
      const srId = nodeToId.get(sr);
      if (srId === undefined) continue;
      const sig = computeAdoptedSignature(sr, doFullHash && Date.now() <= deadline);
      if (adoptedFingerprints.get(sr) !== sig) {
        adoptedFingerprints.set(sr, sig);
        adoptedOut.push([srId, getAdoptedCssList(sr)]);
      }
    }
  }

  function scheduleFlush(): void {
    if (!observing || disposed || flushTimer !== null) return;
    flushTimer = setTimeout(flushMutations, 24);
  }

  function flushMutations(): void {
    flushTimer = null;
    if (!observing || disposed || !snapshotTaken) {
      pendingRecords = [];
      pendingValueIds.clear();
      return;
    }

    checkSameDocumentUrlChange();

    const records = pendingRecords;
    pendingRecords = [];
    const valueIds = Array.from(pendingValueIds);
    pendingValueIds.clear();

    const rm: number[] = [];
    const add: Array<{ parent: number; before: number | null; node: Record<string, unknown> }> = [];
    const attr: Array<[number, string, string | null]> = [];
    const text: Array<[number, string]> = [];
    const css: Array<[number, string]> = [];
    const adopted: Array<[number, string[]]> = [];
    const val: Array<[number, Record<string, unknown>]> = [];

    const addedSet = new Set<DomNodeLike>();
    const removedCandidates = new Set<DomNodeLike>();
    const dirtyAttrNodes = new Map<DomElementLike, Set<string>>();
    const dirtyTextNodes = new Set<DomNodeLike>();
    const dirtyStyleNodes = new Set<DomElementLike>();

    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i]!;
      mutWindowCount += 1;
      if (rec.type === "childList") {
        if (
          rec.target.nodeType === 1 &&
          (rec.target as DomElementLike).tagName.toUpperCase() === "STYLE"
        ) {
          dirtyStyleNodes.add(rec.target as DomElementLike);
          continue;
        }
        for (let j = 0; j < rec.removedNodes.length; j += 1) {
          removedCandidates.add(rec.removedNodes[j]!);
        }
        for (let j = 0; j < rec.addedNodes.length; j += 1) {
          const n = rec.addedNodes[j]!;
          if (shouldSerialize(n)) addedSet.add(n);
        }
      } else if (rec.type === "attributes") {
        const el = rec.target as DomElementLike;
        if (el.nodeType === 1 && !isSkippedElement(el) && rec.attributeName) {
          let set = dirtyAttrNodes.get(el);
          if (!set) {
            set = new Set<string>();
            dirtyAttrNodes.set(el, set);
          }
          set.add(rec.attributeName);
        }
      } else if (rec.type === "characterData") {
        const n = rec.target;
        if (
          n.parentNode &&
          n.parentNode.nodeType === 1 &&
          (n.parentNode as DomElementLike).tagName.toUpperCase() === "STYLE"
        ) {
          dirtyStyleNodes.add(n.parentNode as DomElementLike);
        } else if (n.nodeType === 3) {
          dirtyTextNodes.add(n);
        }
      }
    }

    const removedList: DomNodeLike[] = [];
    for (const node of removedCandidates) {
      if (!node.isConnected) removedList.push(node);
    }
    for (let i = 0; i < removedList.length; i += 1) {
      const node = removedList[i]!;
      const id = nodeToId.get(node);
      if (id !== undefined) {
        rm.push(id);
        purgeSubtree(node);
      }
    }

    const topAdditions: DomNodeLike[] = [];
    for (const node of addedSet) {
      if (!node.isConnected) continue;
      let ancestor = node.parentNode;
      let covered = false;
      while (ancestor) {
        if (addedSet.has(ancestor)) {
          covered = true;
          break;
        }
        ancestor = ancestor.parentNode;
      }
      if (!covered) topAdditions.push(node);
    }

    const limit = { count: idToNode.size, exceeded: false };
    for (let i = 0; i < topAdditions.length; i += 1) {
      const node = topAdditions[i]!;
      const parent = node.parentNode;
      if (!parent) continue;
      const parentId = nodeToId.get(parent);
      if (parentId === undefined) continue;
      appendSubtreeOps(node, parentId, nextSerializedSiblingId(node), add, 0, limit);
      if (limit.exceeded) {
        emitVerdict("stream", "too-large");
        return;
      }
    }

    for (const [el, attrNames] of dirtyAttrNodes.entries()) {
      if (!el.isConnected || addedSet.has(el)) continue;
      const id = nodeToId.get(el);
      if (id === undefined) continue;
      const fullAttrs = serializeAttributes(el);
      const isPassword =
        el.tagName.toUpperCase() === "INPUT" && (el.type || "").toLowerCase() === "password";
      for (const name of attrNames) {
        const lower = name.toLowerCase();
        if (
          lower.startsWith("on") ||
          lower === "integrity" ||
          lower === "nonce" ||
          lower === "crossorigin"
        ) {
          continue;
        }
        if (isPassword && lower === "value") continue;
        if (lower === "contenteditable") {
          attr.push([id, "data-dm-rich-editor", el.hasAttribute(name) ? "1" : null]);
          continue;
        }
        if (el.hasAttribute(name)) {
          attr.push([id, name, fullAttrs[name] ?? el.getAttribute(name)]);
        } else {
          attr.push([id, name, null]);
        }
      }
    }

    for (const node of dirtyTextNodes) {
      if (!node.isConnected || addedSet.has(node)) continue;
      const id = nodeToId.get(node);
      if (id !== undefined) text.push([id, node.nodeValue || ""]);
    }

    const emittedStyleIds = new Set<number>();
    for (const styleEl of dirtyStyleNodes) {
      if (!styleEl.isConnected) continue;
      const id = nodeToId.get(styleEl);
      if (id !== undefined) {
        recordStyleFingerprint(styleEl);
        css.push([id, getStyleElementCss(styleEl)]);
        emittedStyleIds.add(id);
      }
    }

    const polledCss: Array<[number, string]> = [];
    pollCssChanges(polledCss, adopted);
    for (let i = 0; i < polledCss.length; i += 1) {
      const entry = polledCss[i]!;
      if (!emittedStyleIds.has(entry[0])) css.push(entry);
    }

    for (let i = 0; i < valueIds.length; i += 1) {
      const id = valueIds[i]!;
      const node = idToNode.get(id);
      if (!node || !node.isConnected || node.nodeType !== 1) continue;
      const el = node as DomElementLike;
      const tag = el.tagName.toUpperCase();
      if (tag === "INPUT") {
        const inputType = (el.type || "").toLowerCase();
        if (inputType === "password") continue;
        const patch: Record<string, unknown> = { value: el.value ?? "" };
        if (inputType === "checkbox" || inputType === "radio") {
          patch.checked = Boolean(el.checked);
        }
        val.push([id, patch]);
      } else if (tag === "TEXTAREA") {
        val.push([id, { value: el.value ?? "" }]);
      } else if (tag === "SELECT") {
        val.push([id, { selectedIndex: el.selectedIndex ?? -1 }]);
      }
    }

    if (
      rm.length === 0 &&
      add.length === 0 &&
      attr.length === 0 &&
      text.length === 0 &&
      css.length === 0 &&
      adopted.length === 0 &&
      val.length === 0
    ) {
      return;
    }

    seq += 1;
    const opsPayload: Record<string, unknown> = {
      url: loc!.href,
      title: doc!.title || "",
    };
    if (rm.length > 0) opsPayload.rm = rm;
    if (add.length > 0) opsPayload.add = add;
    if (attr.length > 0) opsPayload.attr = attr;
    if (text.length > 0) opsPayload.text = text;
    if (css.length > 0) opsPayload.css = css;
    if (adopted.length > 0) opsPayload.adopted = adopted;
    if (val.length > 0) opsPayload.val = val;

    sendRaw({ k: "ops", tok: docToken, s: seq }, JSON.stringify(opsPayload));
  }

  const observer = new MutationObserverCtor((recs) => {
    if (!observing || disposed) return;
    for (let i = 0; i < recs.length; i += 1) {
      pendingRecords.push(recs[i]!);
    }
    scheduleFlush();
  });

  function observeRoot(root: DomNodeLike | null): void {
    if (!root || !observing || observedRoots.has(root)) return;
    observedRoots.add(root);
    try {
      observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    } catch {
      // ignore
    }
  }

  function startObserving(): void {
    if (!observing || disposed) return;
    if (doc!.documentElement) {
      observeRoot(doc!.documentElement);
    }
    for (const sr of trackedShadows) {
      if (sr.host && sr.host.isConnected) observeRoot(sr);
    }
    if (cssPollTimer === null) {
      cssPollTimer = setInterval(() => {
        if (!observing || disposed || !snapshotTaken) return;
        const css: Array<[number, string]> = [];
        const adopted: Array<[number, string[]]> = [];
        pollCssChanges(css, adopted);
        if (css.length === 0 && adopted.length === 0) return;
        seq += 1;
        const opsPayload: Record<string, unknown> = {};
        if (css.length > 0) opsPayload.css = css;
        if (adopted.length > 0) opsPayload.adopted = adopted;
        sendRaw({ k: "ops", tok: docToken, s: seq }, JSON.stringify(opsPayload));
      }, 400);
    }
  }

  function stopObserving(): void {
    observer.disconnect();
    observedRoots = new WeakSet<DomNodeLike>();
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (cssPollTimer !== null) {
      clearInterval(cssPollTimer);
      cssPollTimer = null;
    }
    pendingRecords = [];
    pendingValueIds.clear();
  }

  const onValueEvent = (rawEvent: unknown) => {
    lastInteractionAt = Date.now();
    if (!observing || disposed) return;
    const target = (rawEvent as { target?: DomNodeLike | null } | null)?.target ?? null;
    if (!target || target.nodeType !== 1) return;
    const id = nodeToId.get(target);
    if (id !== undefined) {
      pendingValueIds.add(id);
      scheduleFlush();
    }
  };

  const onFocusChange = () => {
    const focus = classifyFocus();
    sendRaw({ k: "focus", tok: docToken, node: focus.node, kind: focus.kind });
    evaluateComplexityNow(false);
  };

  const onScroll = (rawEvent: unknown) => {
    const rawTarget = (rawEvent as { target?: unknown } | null)?.target ?? null;
    const target: DomNodeLike | null =
      rawTarget === doc || rawTarget === win || rawTarget === doc!.documentElement
        ? null
        : (rawTarget as DomNodeLike | null);
    const existingTimer = scrollEmitTimers.get(target);
    if (existingTimer !== undefined) clearTimeout(existingTimer);
    scrollEmitTimers.set(
      target,
      setTimeout(() => {
        scrollEmitTimers.delete(target);
        if (disposed) return;
        const left = target
          ? Math.round((target as DomElementLike).scrollLeft)
          : Math.round(win!.scrollX);
        const top = target
          ? Math.round((target as DomElementLike).scrollTop)
          : Math.round(win!.scrollY);
        const nodeId = target ? (nodeToId.get(target) ?? -1) : 0;
        if (nodeId < 0) return;

        let origin: string | null = null;
        const recent = recentClientScrolls.get(target);
        if (
          recent &&
          Date.now() - recent.at < 320 &&
          Math.abs(recent.left - left) <= 3 &&
          Math.abs(recent.top - top) <= 3
        ) {
          origin = recent.viewerId;
        }
        sendRaw({ k: "scroll", tok: docToken, node: nodeId, left, top, origin });
      }, 50),
    );
  };

  const onNavigationEvent = () => {
    checkSameDocumentUrlChange();
  };

  const onPageShow = (rawEvent: unknown) => {
    const persisted = Boolean((rawEvent as { persisted?: boolean } | null)?.persisted);
    if (persisted) {
      docToken = makeToken();
      seq = 0;
      snapshotTaken = false;
      lastVerdictKey = "";
      sendRaw({ k: "doc", tok: docToken });
      if (observing) {
        startObserving();
        emitSnapshot();
      } else {
        evaluateComplexityNow(true);
      }
    }
  };

  const onInteractionActivity = () => {
    lastInteractionAt = Date.now();
  };

  win.addEventListener("input", onValueEvent, true);
  win.addEventListener("change", onValueEvent, true);
  win.addEventListener("focusin", onFocusChange, true);
  win.addEventListener("focusout", onFocusChange, true);
  win.addEventListener("scroll", onScroll, true);
  win.addEventListener("popstate", onNavigationEvent);
  win.addEventListener("hashchange", onNavigationEvent);
  win.addEventListener("pageshow", onPageShow);
  win.addEventListener("pointerdown", onInteractionActivity, true);
  win.addEventListener("keydown", onInteractionActivity, true);

  complexityTimer = setInterval(() => {
    if (disposed) return;
    checkSameDocumentUrlChange();
    evaluateComplexityNow(false);
  }, 1500);

  const boot = () => {
    if (disposed) return;
    sendRaw({ k: "doc", tok: docToken });
    if (observing) {
      startObserving();
      emitSnapshot();
    } else {
      evaluateComplexityNow(false);
    }
  };

  if (doc.readyState === "loading") {
    doc.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }

  const handle: CollectorHandle = {
    get token() {
      return docToken;
    },
    requestSnapshot(reqId?: string) {
      if (disposed) return false;
      if (observing) startObserving();
      return emitSnapshot(reqId);
    },
    setObserving(next: boolean) {
      if (disposed || observing === next) return;
      observing = next;
      if (next) {
        startObserving();
      } else {
        stopObserving();
      }
    },
    setScroll(nodeId: number, left: number, top: number, viewerId?: string) {
      if (disposed) return false;
      if (!nodeId || nodeId === 0) {
        if (viewerId) {
          recentClientScrolls.set(null, { left, top, viewerId, at: Date.now() });
        }
        win!.scrollTo({ left, top, behavior: "instant" });
        return true;
      }
      const node = idToNode.get(nodeId);
      if (node && node.nodeType === 1 && node.isConnected) {
        const el = node as DomElementLike;
        if (viewerId) {
          recentClientScrolls.set(el, { left, top, viewerId, at: Date.now() });
        }
        el.scrollLeft = left;
        el.scrollTop = top;
        return true;
      }
      return false;
    },
    syncValue(nodeId: number, payload: CollectorValueSyncPayload) {
      if (disposed) return false;
      lastInteractionAt = Date.now();
      const node = idToNode.get(nodeId);
      if (!node || node.nodeType !== 1 || !node.isConnected) return false;
      const el = node as DomElementLike;
      const tag = el.tagName.toUpperCase();
      if (tag === "SELECT" && typeof payload.selectedIndex === "number") {
        el.selectedIndex = payload.selectedIndex;
        if (EventCtor) {
          el.dispatchEvent(new EventCtor("input", { bubbles: true, composed: true }));
          el.dispatchEvent(new EventCtor("change", { bubbles: true }));
        }
        return true;
      }
      if (tag === "INPUT") {
        const type = (el.type || "").toLowerCase();
        if ((type === "checkbox" || type === "radio") && typeof payload.checked === "boolean") {
          if (el.checked !== payload.checked) {
            el.checked = payload.checked;
            if (EventCtor) {
              el.dispatchEvent(new EventCtor("input", { bubbles: true, composed: true }));
              el.dispatchEvent(new EventCtor("change", { bubbles: true }));
            }
          }
          return true;
        }
      }
      if ((tag === "INPUT" || tag === "TEXTAREA") && typeof payload.value === "string") {
        const proto =
          tag === "TEXTAREA" ? g.HTMLTextAreaElement?.prototype : g.HTMLInputElement?.prototype;
        const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : undefined;
        if (setter) setter.call(el, payload.value);
        else el.value = payload.value;
        if (typeof payload.selStart === "number" && typeof el.setSelectionRange === "function") {
          try {
            el.setSelectionRange(payload.selStart, payload.selEnd ?? payload.selStart);
          } catch {
            // Non-text inputs throw on setSelectionRange.
          }
        }
        if (EventCtor) {
          el.dispatchEvent(new EventCtor("input", { bubbles: true, composed: true }));
        }
        return true;
      }
      return false;
    },
    focusNode(nodeId: number) {
      if (disposed) return false;
      const node = idToNode.get(nodeId);
      if (node && node.nodeType === 1 && node.isConnected) {
        const el = node as DomElementLike;
        if (typeof el.focus === "function") {
          el.focus({ preventScroll: true });
          return true;
        }
      }
      return false;
    },
    resolvePoint(
      nodeId: number,
      rectIndex: number | null,
      fx: number,
      fy: number,
      scrollIfOffscreen: boolean,
    ) {
      if (disposed) return null;
      const node = idToNode.get(nodeId);
      if (!node || !node.isConnected) return null;
      const el = node.nodeType === 1 ? (node as DomElementLike) : node.parentElement;
      if (!el) return null;

      const pickRect = (): DomRectLike => {
        const rawRects = el.getClientRects();
        const nonEmpty: DomRectLike[] = [];
        for (let i = 0; i < rawRects.length; i += 1) {
          const r = rawRects[i]!;
          if (r.width > 0 && r.height > 0) nonEmpty.push(r);
        }
        if (rectIndex !== null && rectIndex >= 0 && rectIndex < nonEmpty.length) {
          return nonEmpty[rectIndex]!;
        }
        if (nonEmpty.length > 0) return nonEmpty[0]!;
        return el.getBoundingClientRect();
      };

      const clampRatio = (v: number) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0.5));
      const rx = clampRatio(fx);
      const ry = clampRatio(fy);

      let rect = pickRect();
      let x = rect.left + rect.width * rx;
      let y = rect.top + rect.height * ry;
      const vw = win!.innerWidth || 1280;
      const vh = win!.innerHeight || 800;

      if (scrollIfOffscreen && (x < 0 || x > vw || y < 0 || y > vh)) {
        el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
        rect = pickRect();
        x = rect.left + rect.width * rx;
        y = rect.top + rect.height * ry;
      }

      return {
        x: Math.round(Math.min(Math.max(x, 0), Math.max(0, vw - 1))),
        y: Math.round(Math.min(Math.max(y, 0), Math.max(0, vh - 1))),
      };
    },
    evaluateNow() {
      evaluateComplexityNow(false);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopObserving();
      if (complexityTimer !== null) {
        clearInterval(complexityTimer);
        complexityTimer = null;
      }
      for (const timer of scrollEmitTimers.values()) clearTimeout(timer);
      scrollEmitTimers.clear();
      win!.removeEventListener("input", onValueEvent, true);
      win!.removeEventListener("change", onValueEvent, true);
      win!.removeEventListener("focusin", onFocusChange, true);
      win!.removeEventListener("focusout", onFocusChange, true);
      win!.removeEventListener("scroll", onScroll, true);
      win!.removeEventListener("popstate", onNavigationEvent);
      win!.removeEventListener("hashchange", onNavigationEvent);
      win!.removeEventListener("pageshow", onPageShow);
      win!.removeEventListener("pointerdown", onInteractionActivity, true);
      win!.removeEventListener("keydown", onInteractionActivity, true);
      delete g[config.apiKey];
    },
  };

  g[config.apiKey] = handle;
  return handle;
}
