import {
  CHAT_THREAD_TAG,
  EnvironmentId,
  HIDDEN_THREAD_TAG,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
} from "../../components/threadActionMenu.logic";
import { makeThreadFixture } from "../../test-fixtures";
import { SIDEBAR_HIDDEN_COPY } from "../forkCopy";
import {
  HIDDEN_SHELF_DEFAULT_ENABLED,
  adaptThreadActionMenuForHidden,
  applyHiddenOptimisticDrop,
  isSidebarThreadHidden,
  resolveHiddenShelfDefaultEnabled,
  shouldNavigateAfterSidebarHide,
} from "./sidebarHidden";

const ENV_ID = EnvironmentId.make("local");
const PROJECT_ID = ProjectId.make("project-1");

function threadWith(options: {
  readonly id: string;
  readonly tags?: ReadonlyArray<string>;
  readonly settledOverride?: "settled" | "active" | null;
}) {
  const base = makeThreadFixture({
    environmentId: ENV_ID,
    projectId: PROJECT_ID,
    id: ThreadId.make(options.id),
    ...(options.settledOverride === undefined ? {} : { settledOverride: options.settledOverride }),
  });
  return {
    ...base,
    source: {
      ...base.source,
      ...(options.tags === undefined ? {} : { tags: options.tags }),
    },
  };
}

describe("sidebarHidden helpers", () => {
  it("defaults hiddenShelfEnabled off in test mode and on in dev/production", () => {
    expect(resolveHiddenShelfDefaultEnabled("test")).toBe(false);
    expect(resolveHiddenShelfDefaultEnabled("development")).toBe(true);
    expect(resolveHiddenShelfDefaultEnabled("production")).toBe(true);
    expect(HIDDEN_SHELF_DEFAULT_ENABLED).toBe(false);
  });

  it("treats both t3:hidden and legacy settledOverride as Hidden regardless of Chat tag", () => {
    const chatNormal = threadWith({ id: "t1", tags: [CHAT_THREAD_TAG] });
    const classicNormal = threadWith({ id: "t2" });
    const chatHidden = threadWith({ id: "t3", tags: [CHAT_THREAD_TAG, HIDDEN_THREAD_TAG] });
    const classicHidden = threadWith({ id: "t4", tags: [HIDDEN_THREAD_TAG] });
    const legacySettled = threadWith({ id: "t5", settledOverride: "settled" });

    expect(isSidebarThreadHidden(chatNormal, true)).toBe(false);
    expect(isSidebarThreadHidden(classicNormal, true)).toBe(false);
    expect(isSidebarThreadHidden(chatHidden, true)).toBe(true);
    expect(isSidebarThreadHidden(classicHidden, true)).toBe(true);
    expect(isSidebarThreadHidden(legacySettled, true)).toBe(true);

    // When disabled, only legacy settledOverride counts.
    expect(isSidebarThreadHidden(classicHidden, false)).toBe(false);
    expect(isSidebarThreadHidden(legacySettled, false)).toBe(true);
  });

  it("projects t3:hidden onto optimistic drops and navigates when active thread is hidden", () => {
    const classic = threadWith({ id: "t1" });
    const droppedHidden = applyHiddenOptimisticDrop(classic, "settled", true);
    expect(droppedHidden.source.tags).toEqual([HIDDEN_THREAD_TAG]);

    const droppedNormal = applyHiddenOptimisticDrop(droppedHidden, "active", true);
    expect(droppedNormal.source.tags).toEqual([]);

    expect(
      shouldNavigateAfterSidebarHide({
        threadKey: "local:t1",
        currentThreadKey: "local:t1",
        thread: droppedHidden,
        hiddenShelfEnabled: true,
      }),
    ).toBe(true);
    expect(
      shouldNavigateAfterSidebarHide({
        threadKey: "local:t1",
        currentThreadKey: "local:t1",
        thread: droppedNormal,
        hiddenShelfEnabled: true,
      }),
    ).toBe(false);
  });

  it("relabels Settle/Un-settle menu items to Hide/Unhide when enabled", () => {
    const baseState = {
      canOperate: true,
      canTriage: true,
      branch: null,
      isPinned: false,
      isSettled: false,
      autoSettleEnabled: true,
      isSnoozed: false,
      canSnoozeNow: true,
      isRegeneratingTitle: false,
      isRunning: false,
      hasCompletedRun: false,
      supports: {
        settlement: true,
        autoSettleOptOut: false,
        snooze: true,
        pinning: true,
        titleRegeneration: true,
      },
      snoozePresets: [],
      confirmsDelete: false,
    } as const;

    const sidebarHide = adaptThreadActionMenuForHidden(
      buildSidebarThreadMenuItems(baseState),
      true,
      "sidebar",
    );
    expect(sidebarHide.find((item) => item.id === "settle")?.label).toBe(
      SIDEBAR_HIDDEN_COPY.hideAction,
    );

    const sidebarUnhide = adaptThreadActionMenuForHidden(
      buildSidebarThreadMenuItems({ ...baseState, isSettled: true }),
      true,
      "sidebar",
    );
    expect(sidebarUnhide.find((item) => item.id === "unsettle")?.label).toBe(
      SIDEBAR_HIDDEN_COPY.unhideAction,
    );

    const headerHide = adaptThreadActionMenuForHidden(
      buildThreadActionMenuItems(baseState),
      true,
      "header",
    );
    expect(headerHide.find((item) => item.id === "settle")).toMatchObject({
      label: SIDEBAR_HIDDEN_COPY.hideThreadAction,
      icon: "eye-off",
    });
  });
});
