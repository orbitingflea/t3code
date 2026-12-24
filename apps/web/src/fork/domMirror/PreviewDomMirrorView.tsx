import type {
  PreviewStreamControl,
  PreviewStreamInput,
  PreviewStreamPointer,
  PreviewStreamViewport,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import type { DesktopPreviewColorScheme } from "@t3tools/contracts/ipc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MirrorAddOp, MirrorSnapshotMeta } from "@t3tools/contracts/fork/previewDomMirror";
import { type ReactNode, useEffect, useEffectEvent, useReducer, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { createMirrorClient, type MirrorClient } from "./mirrorClient";
import {
  buildMirrorSrcdoc,
  createMirrorDocument,
  type MirrorDocumentHandle,
} from "./mirrorDocument";
import { bindMirrorInput, type MirrorInputBinding } from "./mirrorInput";
import { refreshPreviewMirrorAccess, usePreviewMirrorAccess } from "./previewMirrorAccess";
import {
  DOC_HOLD_MS,
  INITIAL_RENDER_MODE_STATE,
  STREAM_HANDOFF_TIMEOUT_MS,
  computeEffectiveMode,
  reduceRenderMode,
  shouldPauseStream,
  shouldShowMirrorLayer,
} from "./renderMode";
import { usePreviewRenderModePreference } from "./renderModePreference";

const MAX_AUTH_REFUSALS = 2;

export interface MirrorCursorPlacement {
  readonly phase: PreviewStreamPointer["phase"];
  readonly sequence: number;
  readonly left: number;
  readonly top: number;
}

export interface UsePreviewDomMirrorInput {
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly tabId: string;
  readonly visible: boolean;
  readonly documentHidden: boolean;
  readonly viewport: PreviewStreamViewport | null;
  readonly control: PreviewStreamControl | null;
  readonly colorScheme: DesktopPreviewColorScheme;
  readonly send: (input: PreviewStreamInput) => boolean;
  readonly onPointer: (placement: MirrorCursorPlacement) => void;
  readonly onFirstReady: () => void;
}

export interface PreviewDomMirrorResult {
  readonly active: boolean;
  readonly pauseStream: boolean;
  readonly notifyStreamFramePainted: () => void;
  readonly element: ReactNode;
}

interface BufferedSnapshot {
  readonly epoch: number;
  readonly meta: MirrorSnapshotMeta;
  readonly adds: ReadonlyArray<MirrorAddOp>;
}

let nextClientSeq = 0;

function makeClientId(): string {
  nextClientSeq += 1;
  return `m-${nextClientSeq}`;
}

function originOfUrl(raw: string): string {
  const parsed = URL.parse(raw);
  return parsed ? parsed.origin : "'self'";
}

function readIframeContext(
  iframe: HTMLIFrameElement,
): { readonly doc: Document; readonly win: Window } | null {
  try {
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    if (!doc || !win) return null;
    return { doc, win };
  } catch {
    return null;
  }
}

export function usePreviewDomMirror(input: UsePreviewDomMirrorInput): PreviewDomMirrorResult {
  const {
    enabled,
    environmentId,
    threadId,
    tabId,
    visible,
    documentHidden,
    viewport,
    control,
    colorScheme,
    send,
    onPointer,
    onFirstReady,
  } = input;

  const tabKey = `${environmentId}:${threadId}:${tabId}`;
  const [requestedMode] = usePreviewRenderModePreference();
  const [unsupportedTabKey, setUnsupportedTabKey] = useState<string | null>(null);
  const [unavailableTabKey, setUnavailableTabKey] = useState<string | null>(null);
  const [state, dispatch] = useReducer(reduceRenderMode, INITIAL_RENDER_MODE_STATE);
  const [containerSize, setContainerSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  const [snapshotViewportState, setSnapshotViewportState] = useState<{
    readonly tabKey: string;
    readonly viewport: PreviewStreamViewport;
  } | null>(null);
  const [clientId] = useState(makeClientId);

  const unsupported = unsupportedTabKey === tabKey;
  const unavailable = unavailableTabKey === tabKey;
  const snapshotViewport =
    snapshotViewportState?.tabKey === tabKey ? snapshotViewportState.viewport : null;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const clientRef = useRef<MirrorClient | null>(null);
  const docHandleRef = useRef<MirrorDocumentHandle | null>(null);
  const inputBindingRef = useRef<MirrorInputBinding | null>(null);
  const controlRef = useRef<PreviewStreamControl | null>(control);
  const assetBaseRef = useRef("");
  const loadedDocRef = useRef<Document | null>(null);
  const pendingSnapshotRef = useRef<BufferedSnapshot | null>(null);
  const authRefusalsRef = useRef(0);
  const authRefusalScopeRef = useRef<string | null>(null);
  const settledOnceRef = useRef(false);

  const canOperate = control === null ? true : control.canOperate;
  const eligible = enabled && !unsupported && !unavailable && canOperate;
  const shouldConnect = eligible && visible && requestedMode !== "stream";
  const wantDom = shouldConnect && !documentHidden;

  const mirrorAccess = usePreviewMirrorAccess(environmentId, shouldConnect);
  const assetOrigin = mirrorAccess ? originOfUrl(mirrorAccess.httpBase) : "'self'";
  const srcdoc = buildMirrorSrcdoc(assetOrigin);

  const effectiveViewport = viewport ?? snapshotViewport;
  const computeLayout = (vp: PreviewStreamViewport | null) => {
    const box = containerSize;
    if (!box || !vp || vp.width < 1 || vp.height < 1) return null;
    const fit = Math.min(box.width / vp.width, box.height / vp.height);
    const scaledWidth = vp.width * fit;
    const scaledHeight = vp.height * fit;
    return {
      left: (box.width - scaledWidth) / 2,
      top: (box.height - scaledHeight) / 2,
      width: vp.width,
      height: vp.height,
      fit,
    };
  };

  const sendInput = useEffectEvent((msg: PreviewStreamInput) => send(msg));
  const handlePointer = useEffectEvent((pointer: PreviewStreamPointer) => {
    const boxLayout = computeLayout(effectiveViewport);
    if (!boxLayout) return;
    onPointer({
      phase: pointer.phase,
      sequence: pointer.sequence,
      left: boxLayout.left + pointer.x * boxLayout.fit,
      top: boxLayout.top + pointer.y * boxLayout.fit,
    });
  });
  const notifyFirstReady = useEffectEvent(() => onFirstReady());
  const readWantDom = useEffectEvent(() => wantDom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest control state readable from imperative iframe DOM listeners
  useEffect(() => {
    controlRef.current = control;
  }, [control]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs preference and eligibility into the render mode reducer
  useEffect(() => {
    dispatch({ type: "syncConfig", requested: requestedMode, eligible });
  }, [eligible, requestedMode]);

  const effectiveMode = computeEffectiveMode(state);
  const active = shouldShowMirrorLayer(state);
  const pauseStream = shouldPauseStream(state);
  const holdingEpoch = state.holding ? state.epoch : 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- settles PreviewView's loading spinner if DOM beats the first pixel frame
  useEffect(() => {
    if (active && !settledOnceRef.current) {
      settledOnceRef.current = true;
      notifyFirstReady();
    }
  }, [active]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expires paint holding across slow document navigations
  useEffect(() => {
    if (holdingEpoch === 0) return;
    const timer = setTimeout(() => dispatch({ type: "holdExpired" }), DOC_HOLD_MS);
    return () => clearTimeout(timer);
  }, [holdingEpoch]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- guarantees stream handoff completes even if a static tab delays painting a new JPEG
  useEffect(() => {
    if (!state.handoffToStream) return;
    const timer = setTimeout(
      () => dispatch({ type: "streamFramePainted" }),
      STREAM_HANDOFF_TIMEOUT_MS,
    );
    return () => clearTimeout(timer);
  }, [state.handoffToStream]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes mirror container box for aspect-fit scaling and agent cursor placement
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !shouldConnect) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      const next = { width: Math.round(rect.width), height: Math.round(rect.height) };
      setContainerSize((prev) =>
        prev && prev.width === next.width && prev.height === next.height ? prev : next,
      );
    };
    measure();
    return observeResize(el, measure);
  }, [shouldConnect]);

  const applyBufferedSnapshot = useEffectEvent((snap: BufferedSnapshot): boolean => {
    const handle = docHandleRef.current;
    if (!handle) {
      pendingSnapshotRef.current = snap;
      return true;
    }
    const result = handle.applySnapshot(snap.meta, snap.adds);
    if (!result.ok) {
      dispatch({ type: "broken", reason: result.reason ?? "apply-error", hard: true });
      return false;
    }
    setSnapshotViewportState({ tabKey, viewport: snap.meta.viewport });
    dispatch({ type: "snapshotReady", epoch: snap.epoch });
    return true;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens and cleans up the read-only mirror WebSocket feed
  useEffect(() => {
    const refusalScope = shouldConnect ? tabKey : null;
    if (authRefusalScopeRef.current !== refusalScope) {
      authRefusalScopeRef.current = refusalScope;
      authRefusalsRef.current = 0;
    }
    settledOnceRef.current = false;
    pendingSnapshotRef.current = null;
    if (!shouldConnect || !mirrorAccess) {
      dispatch({ type: "socketClose" });
      return;
    }

    const client = createMirrorClient(
      {
        access: mirrorAccess,
        threadId,
        tabId,
        clientId,
        wantDom: readWantDom(),
      },
      {
        onOpen: () => {
          authRefusalsRef.current = 0;
          dispatch({ type: "socketOpen" });
        },
        onClose: () => {
          pendingSnapshotRef.current = null;
          dispatch({ type: "socketClose" });
        },
        onHello: ({ assetBase }) => {
          assetBaseRef.current = assetBase;
        },
        onDoc: (epoch) => {
          pendingSnapshotRef.current = null;
          dispatch({ type: "doc", epoch });
        },
        onVerdict: (verdict) => {
          dispatch({
            type: "verdict",
            epoch: verdict.epoch,
            mode: verdict.mode,
            ...(verdict.reason ? { reason: verdict.reason } : {}),
            ...(verdict.nav ? { nav: true } : {}),
          });
        },
        onSnapshot: ({ epoch, meta, adds }) => applyBufferedSnapshot({ epoch, meta, adds }),
        onOps: ({ d }) => {
          const handle = docHandleRef.current;
          if (!handle) return false;
          const result = handle.applyOps(d);
          if (!result.ok) return false;
          return true;
        },
        onScroll: ({ node, left, top }) => {
          docHandleRef.current?.applyServerScroll(node, left, top);
        },
        onPointer: (pointer) => {
          handlePointer(pointer);
        },
        onResyncStorm: () => {
          dispatch({ type: "broken", reason: "resync-storm", hard: true });
        },
        onUnsupported: () => {
          setUnsupportedTabKey(tabKey);
        },
        onGone: () => {
          dispatch({ type: "socketClose" });
        },
        onUnauthorized: () => {
          const nextRefusals = authRefusalsRef.current + 1;
          authRefusalsRef.current = nextRefusals;
          if (nextRefusals >= MAX_AUTH_REFUSALS) {
            setUnavailableTabKey(tabKey);
            return;
          }
          refreshPreviewMirrorAccess(environmentId);
        },
      },
    );

    clientRef.current = client;
    return () => {
      client.stop();
      if (clientRef.current === client) clientRef.current = null;
      dispatch({ type: "socketClose" });
    };
  }, [clientId, environmentId, mirrorAccess, shouldConnect, tabId, tabKey, threadId]);

  const bindIframeRef = (el: HTMLIFrameElement | null) => {
    iframeRef.current = el;
    if (el === null) {
      inputBindingRef.current?.dispose();
      inputBindingRef.current = null;
      docHandleRef.current = null;
      loadedDocRef.current = null;
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pauses collector observation when hidden or when auto verdict chooses stream
  useEffect(() => {
    const serverWantsDom =
      wantDom &&
      (requestedMode === "dom" ||
        state.verdict !== "stream" ||
        (state.verdict === "stream" && state.broken && !state.brokenHard));
    clientRef.current?.setWantDom(serverWantsDom);
  }, [requestedMode, state.broken, state.brokenHard, state.verdict, wantDom]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes iframe listeners on unmount
  useEffect(
    () => () => {
      inputBindingRef.current?.dispose();
      inputBindingRef.current = null;
      docHandleRef.current = null;
      loadedDocRef.current = null;
    },
    [],
  );

  const handleIframeLoad = () => {
    const iframe = iframeRef.current;
    if (!iframe) return;
    const ctx = readIframeContext(iframe);

    if (loadedDocRef.current !== null && (!ctx || loadedDocRef.current !== ctx.doc)) {
      // Unexpected navigation inside the mirror frame (same-origin or cross-origin):
      // reset to script-free srcdoc and resync.
      loadedDocRef.current = null;
      inputBindingRef.current?.dispose();
      inputBindingRef.current = null;
      docHandleRef.current = null;
      dispatch({ type: "broken", reason: "frame-navigated", hard: true });
      iframe.srcdoc = srcdoc;
      clientRef.current?.requestResync("frame-navigated");
      return;
    }

    if (!ctx) return;
    const { doc, win } = ctx;

    loadedDocRef.current = doc;
    inputBindingRef.current?.dispose();
    const inputBinding = bindMirrorInput({
      doc,
      win,
      clientId,
      getDocument: () => docHandleRef.current,
      getControl: () => controlRef.current,
      send: (msg) => sendInput(msg),
      onPlaceholderInteract: () => {
        dispatch({ type: "broken", reason: "placeholder-click", hard: false });
      },
    });
    inputBindingRef.current = inputBinding;

    docHandleRef.current = createMirrorDocument({
      doc,
      win,
      getAssetBase: () => assetBaseRef.current,
      isFocusedNode: (id) => inputBinding.isFocusedNode(id),
      onServerScrollApplied: (target) => inputBinding.markServerScroll(target),
    });

    const buffered = pendingSnapshotRef.current;
    if (buffered) {
      pendingSnapshotRef.current = null;
      applyBufferedSnapshot(buffered);
    }
  };

  const layout = computeLayout(effectiveViewport);
  const iframeColorScheme = colorScheme === "system" ? "light dark" : colorScheme;

  const notifyStreamFramePainted = () => {
    dispatch({ type: "streamFramePainted" });
  };

  const element: ReactNode = shouldConnect ? (
    <div
      ref={containerRef}
      data-preview-dom-mirror={active ? "active" : "standby"}
      data-preview-render-mode={effectiveMode}
      className={cn(
        "absolute inset-0 overflow-hidden",
        active ? "z-[5]" : "pointer-events-none invisible",
      )}
    >
      <iframe
        key={srcdoc}
        ref={bindIframeRef}
        title="Live page preview"
        sandbox="allow-same-origin"
        srcDoc={srcdoc}
        onLoad={handleIframeLoad}
        className="absolute border-0 bg-white"
        style={
          layout
            ? {
                left: layout.left,
                top: layout.top,
                width: layout.width,
                height: layout.height,
                transform: Math.abs(layout.fit - 1) > 0.001 ? `scale(${layout.fit})` : undefined,
                transformOrigin: "top left",
                colorScheme: iframeColorScheme,
              }
            : {
                inset: 0,
                width: "100%",
                height: "100%",
                colorScheme: iframeColorScheme,
              }
        }
      />
    </div>
  ) : null;

  return {
    active,
    pauseStream,
    notifyStreamFramePainted,
    element,
  };
}
