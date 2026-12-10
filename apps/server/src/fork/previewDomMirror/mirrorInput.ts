import type { MirrorInput, MirrorMouseButton } from "@t3tools/contracts/fork/previewDomMirror";

import type { TabMirrorHandle } from "./TabMirror.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const num = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const optNum = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const buttonOf = (value: unknown): MirrorMouseButton =>
  value === "left" || value === "middle" || value === "right" ? value : "none";

export function parseMirrorInput(message: Record<string, unknown>): MirrorInput | null {
  if (message.type !== "mirror" || !isRecord(message.op)) return null;
  const op = message.op;
  const node = num(op.node, -1);
  if (node < 0) return null;

  switch (op.k) {
    case "pointer": {
      if (op.action !== "down" && op.action !== "up" && op.action !== "move") return null;
      const rectIndex = optNum(op.rectIndex);
      return {
        k: "pointer",
        action: op.action,
        node,
        ...(rectIndex !== undefined ? { rectIndex } : {}),
        fx: num(op.fx, 0.5),
        fy: num(op.fy, 0.5),
        button: buttonOf(op.button),
        buttons: num(op.buttons, 0),
        clickCount: num(op.clickCount, op.action === "move" ? 0 : 1),
        modifiers: num(op.modifiers, 0),
      };
    }
    case "wheel": {
      const rectIndex = optNum(op.rectIndex);
      return {
        k: "wheel",
        node,
        ...(rectIndex !== undefined ? { rectIndex } : {}),
        fx: num(op.fx, 0.5),
        fy: num(op.fy, 0.5),
        deltaX: num(op.deltaX, 0),
        deltaY: num(op.deltaY, 0),
        modifiers: num(op.modifiers, 0),
      };
    }
    case "probe": {
      const rectIndex = optNum(op.rectIndex);
      return {
        k: "probe",
        node,
        ...(rectIndex !== undefined ? { rectIndex } : {}),
        fx: num(op.fx, 0.5),
        fy: num(op.fy, 0.5),
      };
    }
    case "scroll":
      return {
        k: "scroll",
        node,
        left: num(op.left, 0),
        top: num(op.top, 0),
        ...(typeof op.origin === "string" && op.origin.length > 0 ? { origin: op.origin } : {}),
      };
    case "value": {
      const selectedIndex = optNum(op.selectedIndex);
      const selStart = optNum(op.selStart);
      const selEnd = optNum(op.selEnd);
      return {
        k: "value",
        node,
        ...(typeof op.value === "string" ? { value: op.value } : {}),
        ...(typeof op.checked === "boolean" ? { checked: op.checked } : {}),
        ...(selectedIndex !== undefined ? { selectedIndex } : {}),
        ...(selStart !== undefined ? { selStart } : {}),
        ...(selEnd !== undefined ? { selEnd } : {}),
      };
    }
    case "focus":
      return { k: "focus", node };
    default:
      return null;
  }
}

export function mirrorCoalesceKey(message: Record<string, unknown>): string | null {
  const op = parseMirrorInput(message);
  if (!op) return null;
  switch (op.k) {
    case "pointer":
      if (op.action === "move" && op.button === "none" && op.buttons === 0) {
        return `mirror:hover:${op.modifiers}`;
      }
      return null;
    case "wheel":
      return `mirror:wheel:${op.node}:${op.modifiers}:${Math.sign(op.deltaX)}:${Math.sign(op.deltaY)}`;
    case "scroll":
      return `mirror:scroll:${op.node}`;
    case "value":
      return `mirror:value:${op.node}`;
    default:
      return null;
  }
}

export function mergeCoalescedMirrorMessage(
  waiting: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const prevOp = parseMirrorInput(waiting);
  const nextOp = parseMirrorInput(next);
  if (prevOp?.k === "wheel" && nextOp?.k === "wheel") {
    return {
      type: "mirror",
      op: {
        ...nextOp,
        deltaX: prevOp.deltaX + nextOp.deltaX,
        deltaY: prevOp.deltaY + nextOp.deltaY,
      },
    };
  }
  return next;
}

export async function executeMirrorInput(input: {
  readonly tabMirror: TabMirrorHandle;
  readonly viewerId: string;
  readonly op: MirrorInput;
  readonly dispatch: (standard: Record<string, unknown>) => Promise<unknown>;
}): Promise<void> {
  const { tabMirror, viewerId, op, dispatch } = input;
  switch (op.k) {
    case "pointer": {
      const point = await tabMirror.resolvePoint(
        op.node,
        op.rectIndex ?? null,
        op.fx,
        op.fy,
        op.action === "down",
      );
      if (!point) return;
      await dispatch({
        type: "mouse",
        action: op.action,
        x: point.x,
        y: point.y,
        button: op.button,
        buttons: op.buttons,
        clickCount: op.clickCount,
        modifiers: op.modifiers,
      });
      return;
    }
    case "wheel": {
      const point = await tabMirror.resolvePoint(
        op.node,
        op.rectIndex ?? null,
        op.fx,
        op.fy,
        false,
      );
      if (!point) return;
      await dispatch({
        type: "wheel",
        x: point.x,
        y: point.y,
        deltaX: op.deltaX,
        deltaY: op.deltaY,
        modifiers: op.modifiers,
      });
      return;
    }
    case "probe": {
      const point = await tabMirror.resolvePoint(
        op.node,
        op.rectIndex ?? null,
        op.fx,
        op.fy,
        false,
      );
      if (!point) return;
      await dispatch({
        type: "probe",
        x: point.x,
        y: point.y,
      });
      return;
    }
    case "scroll":
      await tabMirror.setScroll(op.node, op.left, op.top, op.origin ?? viewerId);
      return;
    case "value":
      await tabMirror.syncValue(op.node, {
        ...(op.value !== undefined ? { value: op.value } : {}),
        ...(op.checked !== undefined ? { checked: op.checked } : {}),
        ...(op.selectedIndex !== undefined ? { selectedIndex: op.selectedIndex } : {}),
        ...(op.selStart !== undefined ? { selStart: op.selStart } : {}),
        ...(op.selEnd !== undefined ? { selEnd: op.selEnd } : {}),
      });
      return;
    case "focus":
      await tabMirror.focusNode(op.node);
  }
}
