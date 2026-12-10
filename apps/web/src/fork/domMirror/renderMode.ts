import {
  MIRROR_HARD_FAILURE_REASONS,
  type MirrorRenderModePreference,
  type MirrorVerdictReason,
} from "@t3tools/contracts/fork/previewDomMirror";

export const DOC_HOLD_MS = 1_200;
export const STREAM_HANDOFF_TIMEOUT_MS = 400;

export interface RenderModeState {
  readonly requested: MirrorRenderModePreference;
  readonly eligible: boolean;
  readonly socket: "closed" | "open";
  readonly epoch: number;
  readonly ready: boolean;
  readonly holding: boolean;
  readonly verdict: "unknown" | "dom" | "stream";
  readonly verdictReason: MirrorVerdictReason | null;
  readonly broken: boolean;
  readonly brokenReason: string | null;
  readonly brokenHard: boolean;
  readonly handoffToStream: boolean;
  readonly hasTree: boolean;
}

export const INITIAL_RENDER_MODE_STATE: RenderModeState = {
  requested: "auto",
  eligible: false,
  socket: "closed",
  epoch: 0,
  ready: false,
  holding: false,
  verdict: "unknown",
  verdictReason: null,
  broken: false,
  brokenReason: null,
  brokenHard: false,
  handoffToStream: false,
  hasTree: false,
};

export type RenderModeAction =
  | {
      readonly type: "syncConfig";
      readonly requested: MirrorRenderModePreference;
      readonly eligible: boolean;
    }
  | { readonly type: "socketOpen" }
  | { readonly type: "socketClose" }
  | { readonly type: "doc"; readonly epoch: number }
  | { readonly type: "holdExpired" }
  | { readonly type: "snapshotReady"; readonly epoch: number }
  | {
      readonly type: "verdict";
      readonly epoch: number;
      readonly mode: "dom" | "stream";
      readonly reason?: MirrorVerdictReason;
      readonly nav?: boolean;
    }
  | { readonly type: "broken"; readonly reason: string; readonly hard: boolean }
  | { readonly type: "streamFramePainted" };

export function computeEffectiveMode(state: RenderModeState): "dom" | "stream" {
  if (state.requested === "stream") return "stream";
  if (!state.eligible) return "stream";
  if (state.socket !== "open") return "stream";
  if (!state.ready && !state.holding) return "stream";
  if (state.broken) return "stream";

  if (state.requested === "dom") {
    if (
      state.verdict === "stream" &&
      state.verdictReason !== null &&
      MIRROR_HARD_FAILURE_REASONS.has(state.verdictReason)
    ) {
      return "stream";
    }
    return "dom";
  }

  // requested === "auto"
  if (state.holding && state.verdict === "unknown") return "dom";
  return state.verdict === "dom" ? "dom" : "stream";
}

export function shouldShowMirrorLayer(state: RenderModeState): boolean {
  if (computeEffectiveMode(state) === "dom") return true;
  return state.handoffToStream && state.hasTree && state.eligible;
}

export function shouldPauseStream(state: RenderModeState): boolean {
  return computeEffectiveMode(state) === "dom" && !state.handoffToStream;
}

function finalizeTransition(prev: RenderModeState, next: RenderModeState): RenderModeState {
  const prevEffective = computeEffectiveMode(prev);
  const nextEffective = computeEffectiveMode(next);
  if (prevEffective === "dom" && nextEffective === "stream" && next.hasTree && next.eligible) {
    return { ...next, handoffToStream: true };
  }
  if (nextEffective === "dom" && next.handoffToStream) {
    return { ...next, handoffToStream: false };
  }
  return next;
}

export function reduceRenderMode(
  state: RenderModeState,
  action: RenderModeAction,
): RenderModeState {
  switch (action.type) {
    case "syncConfig": {
      if (state.requested === action.requested && state.eligible === action.eligible) return state;
      const next: RenderModeState = {
        ...state,
        requested: action.requested,
        eligible: action.eligible,
        ...(action.eligible ? {} : { handoffToStream: false }),
      };
      return finalizeTransition(state, next);
    }

    case "socketOpen": {
      if (state.socket === "open") return state;
      return finalizeTransition(state, { ...state, socket: "open" });
    }

    case "socketClose": {
      const next: RenderModeState = {
        ...state,
        socket: "closed",
        epoch: 0,
        ready: false,
        holding: false,
        verdict: "unknown",
        verdictReason: null,
        broken: false,
        brokenReason: null,
        brokenHard: false,
        hasTree: false,
        handoffToStream: false,
      };
      return next;
    }

    case "doc": {
      if (action.epoch <= state.epoch) return state;
      const wasShowingDom = computeEffectiveMode(state) === "dom" && state.hasTree;
      const next: RenderModeState = {
        ...state,
        epoch: action.epoch,
        ready: false,
        holding: wasShowingDom,
        verdict: "unknown",
        verdictReason: null,
        broken: false,
        brokenReason: null,
        brokenHard: false,
      };
      return finalizeTransition(state, next);
    }

    case "holdExpired": {
      if (!state.holding) return state;
      return finalizeTransition(state, { ...state, holding: false });
    }

    case "snapshotReady": {
      if (action.epoch !== state.epoch) return state;
      const next: RenderModeState = {
        ...state,
        ready: true,
        holding: false,
        hasTree: true,
      };
      return finalizeTransition(state, next);
    }

    case "verdict": {
      if (action.epoch !== state.epoch) return state;
      const clearSoftBroken = action.nav === true && state.broken && !state.brokenHard;
      const next: RenderModeState = {
        ...state,
        verdict: action.mode,
        verdictReason: action.mode === "stream" ? (action.reason ?? null) : null,
        ...(clearSoftBroken ? { broken: false, brokenReason: null, brokenHard: false } : {}),
      };
      return finalizeTransition(state, next);
    }

    case "broken": {
      if (state.broken && state.brokenHard) return state;
      const next: RenderModeState = {
        ...state,
        broken: true,
        brokenReason: action.reason,
        brokenHard: action.hard,
        holding: false,
      };
      return finalizeTransition(state, next);
    }

    case "streamFramePainted": {
      if (!state.handoffToStream) return state;
      return { ...state, handoffToStream: false };
    }
  }
}
