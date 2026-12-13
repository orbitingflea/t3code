import { describe, expect, it } from "vite-plus/test";

import {
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  setThreadDetailsItem,
  THREAD_DETAILS_ITEMS,
} from "../../components/chat/threadDetailsItems";
import { findExistingTerminalSurface, resolveQuickOpenTargets } from "./quickOpen.logic";

const scriptsItem = THREAD_DETAILS_ITEMS.find((item) => item.id === "scripts")!;
const quickOpenItem = THREAD_DETAILS_ITEMS.find((item) => item.id === "quickOpen")!;

describe("thread details quick open defaults and logic", () => {
  it("hides Project scripts by default and shows Quick open by default", () => {
    const defaults = resolveThreadDetailsVisibility({
      threadDetailsItems: {},
      threadDetailsUsageEnabled: false,
    });
    expect(defaults.scripts).toBe(false);
    expect(defaults.quickOpen).toBe(true);

    // Explicit user overrides remain supported and return to empty when reset to defaults.
    expect(
      setThreadDetailsItem(
        { threadDetailsItems: {}, threadDetailsUsageEnabled: false },
        scriptsItem,
        true,
      ),
    ).toEqual({ scripts: true });
    expect(
      setThreadDetailsItem(
        { threadDetailsItems: { scripts: true }, threadDetailsUsageEnabled: false },
        scriptsItem,
        false,
      ),
    ).toEqual({});
    expect(
      setThreadDetailsItem(
        { threadDetailsItems: {}, threadDetailsUsageEnabled: false },
        quickOpenItem,
        false,
      ),
    ).toEqual({ quickOpen: false });
  });

  it("inserts quickOpen after scripts for existing saved orders", () => {
    const order = resolveThreadDetailsOrder({
      threadDetailsOrder: ["environment", "openIn", "scripts", "branch"],
    });
    expect(order.indexOf("quickOpen")).toBe(order.indexOf("scripts") + 1);
  });

  it("orders targets as Whiteboard, Taskboard, Tree, Terminal based on availability", () => {
    expect(
      resolveQuickOpenTargets({
        whiteboardOffered: true,
        treeChatOffered: true,
        terminalAvailable: true,
      }),
    ).toEqual(["whiteboard", "taskboard", "tree-chat", "terminal"]);
    expect(
      resolveQuickOpenTargets({
        whiteboardOffered: true,
        treeChatOffered: false,
        terminalAvailable: true,
      }),
    ).toEqual(["whiteboard", "taskboard", "terminal"]);
    expect(
      resolveQuickOpenTargets({
        whiteboardOffered: false,
        treeChatOffered: true,
        terminalAvailable: true,
      }),
    ).toEqual(["taskboard", "tree-chat", "terminal"]);
    expect(
      resolveQuickOpenTargets({
        whiteboardOffered: false,
        treeChatOffered: true,
        terminalAvailable: false,
      }),
    ).toEqual(["taskboard", "tree-chat"]);
    expect(
      resolveQuickOpenTargets({
        whiteboardOffered: false,
        treeChatOffered: false,
        terminalAvailable: false,
      }),
    ).toEqual(["taskboard"]);
  });

  it("prefers the active terminal, then the split pane terminal, then the first terminal tab", () => {
    const term1 = {
      id: "terminal:t1" as const,
      kind: "terminal" as const,
      resourceId: "t1",
      terminalIds: ["t1"],
      activeTerminalId: "t1",
    };
    const term2 = {
      id: "terminal:t2" as const,
      kind: "terminal" as const,
      resourceId: "t2",
      terminalIds: ["t2"],
      activeTerminalId: "t2",
    };
    const taskboard = { id: "taskboard" as const, kind: "taskboard" as const };

    expect(
      findExistingTerminalSurface({ activeSurfaceId: null, surfaces: [taskboard] }),
    ).toBeNull();
    expect(
      findExistingTerminalSurface({
        activeSurfaceId: "terminal:t2",
        surfaces: [term1, term2],
      })?.id,
    ).toBe("terminal:t2");
    expect(
      findExistingTerminalSurface({
        activeSurfaceId: "taskboard",
        surfaces: [term1, taskboard, term2],
        split: { rightIds: ["terminal:t2"], otherShownId: "terminal:t2", ratio: 0.5 },
      })?.id,
    ).toBe("terminal:t2");
    expect(
      findExistingTerminalSurface({
        activeSurfaceId: "taskboard",
        surfaces: [taskboard, term1, term2],
      })?.id,
    ).toBe("terminal:t1");
  });
});
