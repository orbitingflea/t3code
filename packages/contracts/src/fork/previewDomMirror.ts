import * as Schema from "effect/Schema";

export const PREVIEW_MIRROR_BASE_PATH = "/api/preview-mirror";
export const PREVIEW_MIRROR_PROTOCOL_VERSION = 1 as const;
export const PREVIEW_MIRROR_UNAUTHORIZED_CLOSE_CODE = 4401;
export const PREVIEW_MIRROR_TAB_GONE_CLOSE_CODE = 4404;
export const PREVIEW_MIRROR_UNSUPPORTED_CLOSE_CODE = 4409;

export type MirrorRenderModePreference = "auto" | "dom" | "stream";

export type MirrorVerdictReason =
  | "video"
  | "canvas"
  | "frame"
  | "churn"
  | "too-large"
  | "not-html"
  | "rich-editor"
  | "collector-error";

export const MIRROR_HARD_FAILURE_REASONS: ReadonlySet<MirrorVerdictReason> = new Set([
  "not-html",
  "too-large",
  "collector-error",
]);

export type MirrorMouseButton = "none" | "left" | "middle" | "right";

export type MirrorNodeData =
  | {
      readonly id: number;
      readonly t: 3;
      readonly v: string;
    }
  | {
      readonly id: number;
      readonly t: 1;
      readonly tag: string;
      readonly ns?: string;
      readonly attrs?: Record<string, string>;
      readonly cssText?: string;
      readonly val?: string;
      readonly chk?: boolean;
      readonly sel?: number;
      readonly canvasData?: string;
      readonly scroll?: readonly [number, number];
      readonly shadowId?: number;
      readonly adoptedCss?: ReadonlyArray<string>;
    };

export interface MirrorAddOp {
  readonly parent: number;
  readonly before: number | null;
  readonly node: MirrorNodeData;
}

export interface MirrorSnapshotMeta {
  readonly url: string;
  readonly baseURI: string;
  readonly title: string;
  readonly rootId: number;
  readonly rootAttrs: Record<string, string>;
  readonly adoptedCss: ReadonlyArray<string>;
  readonly scroll: readonly [number, number];
  readonly viewport: {
    readonly width: number;
    readonly height: number;
  };
}

export interface MirrorValuePatch {
  readonly value?: string;
  readonly checked?: boolean;
  readonly selectedIndex?: number;
}

export interface MirrorOps {
  readonly url?: string;
  readonly title?: string;
  readonly rm?: ReadonlyArray<number>;
  readonly add?: ReadonlyArray<MirrorAddOp>;
  readonly attr?: ReadonlyArray<readonly [id: number, name: string, value: string | null]>;
  readonly text?: ReadonlyArray<readonly [id: number, value: string]>;
  readonly css?: ReadonlyArray<readonly [id: number, cssText: string]>;
  readonly adopted?: ReadonlyArray<readonly [scope: number, cssText: ReadonlyArray<string>]>;
  readonly val?: ReadonlyArray<readonly [id: number, value: MirrorValuePatch]>;
  readonly canvas?: ReadonlyArray<readonly [id: number, dataUrl: string]>;
}

export type MirrorServerMessage =
  | {
      readonly t: "hello";
      readonly v: typeof PREVIEW_MIRROR_PROTOCOL_VERSION;
      readonly assetBase: string;
      readonly assetKey: string;
    }
  | {
      readonly t: "doc";
      readonly e: number;
    }
  | {
      readonly t: "verdict";
      readonly e: number;
      readonly mode: "dom" | "stream";
      readonly reason?: MirrorVerdictReason;
      readonly nav?: boolean;
    }
  | {
      readonly t: "snap";
      readonly e: number;
      readonly asOf: number;
      readonly part: number;
      readonly last: boolean;
      readonly reqId?: string;
      readonly meta?: MirrorSnapshotMeta;
      readonly add: ReadonlyArray<MirrorAddOp>;
    }
  | {
      readonly t: "ops";
      readonly e: number;
      readonly s: number;
      readonly d: MirrorOps;
    }
  | {
      readonly t: "scroll";
      readonly e: number;
      readonly node: number;
      readonly left: number;
      readonly top: number;
    }
  | {
      readonly t: "focus";
      readonly e: number;
      readonly node: number | null;
      readonly kind: "native" | "rich" | "none";
    }
  | {
      readonly t: "pointer";
      readonly phase: "move" | "click";
      readonly x: number;
      readonly y: number;
      readonly sequence: number;
    };

export const MirrorClientAckMessage = Schema.Struct({
  t: Schema.Literal("ack"),
  e: Schema.Finite,
  s: Schema.Finite,
});

export const MirrorClientWantMessage = Schema.Struct({
  t: Schema.Literal("want"),
  dom: Schema.Boolean,
});

export const MirrorClientResyncMessage = Schema.Struct({
  t: Schema.Literal("resync"),
  e: Schema.Finite,
  reason: Schema.String,
  reqId: Schema.optional(Schema.String),
});

export const MirrorClientMessageSchema = Schema.Union([
  MirrorClientAckMessage,
  MirrorClientWantMessage,
  MirrorClientResyncMessage,
]);

export type MirrorClientMessage = typeof MirrorClientMessageSchema.Type;

export type MirrorInput =
  | {
      readonly k: "pointer";
      readonly action: "down" | "up" | "move";
      readonly node: number;
      readonly rectIndex?: number;
      readonly fx: number;
      readonly fy: number;
      readonly button: MirrorMouseButton;
      readonly buttons: number;
      readonly clickCount: number;
      readonly modifiers: number;
    }
  | {
      readonly k: "wheel";
      readonly node: number;
      readonly rectIndex?: number;
      readonly fx: number;
      readonly fy: number;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly modifiers: number;
    }
  | {
      readonly k: "probe";
      readonly node: number;
      readonly rectIndex?: number;
      readonly fx: number;
      readonly fy: number;
    }
  | {
      readonly k: "scroll";
      readonly node: number;
      readonly left: number;
      readonly top: number;
      readonly origin?: string;
    }
  | {
      readonly k: "value";
      readonly node: number;
      readonly value?: string;
      readonly checked?: boolean;
      readonly selectedIndex?: number;
      readonly selStart?: number;
      readonly selEnd?: number;
    }
  | {
      readonly k: "focus";
      readonly node: number;
    };
