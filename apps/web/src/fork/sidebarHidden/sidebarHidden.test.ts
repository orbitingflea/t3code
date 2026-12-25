import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { HIDDEN_THREAD_TAG } from "@t3tools/contracts/fork/sidebarHidden";
import { isSettledOrHiddenThread } from "@t3tools/client-runtime/fork/sidebar-hidden";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  applySidebarThreadDrop,
  shouldNavigateAfterThreadPark,
} from "../../components/Sidebar.logic";
import { makeThreadFixture } from "../../test-fixtures";
import { SIDEBAR_HIDDEN_COPY } from "../forkCopy";
import {
  __setHiddenShelfEnabledForTests,
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  hiddenAsSettled,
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
  afterEach(() => __setHiddenShelfEnabledForTests(undefined));

  it("drops a hidden thread as the settled thread it stands in for", () => {
    const now = "2026-01-02T00:00:00.000Z";
    const hidden = threadWith({ id: "t1", tags: ["ops", HIDDEN_THREAD_TAG] });

    const kept = applySidebarThreadDrop(hiddenAsSettled(hidden), "settled", now);
    expect(isSettledOrHiddenThread(kept)).toBe(true);

    const unhidden = applySidebarThreadDrop(hiddenAsSettled(hidden), "active", now);
    expect(isSettledOrHiddenThread(unhidden)).toBe(false);
    expect(unhidden).toMatchObject({ unsettledAt: now, source: { tags: ["ops"] } });
  });

  it("leaves the open thread once it is hidden", () => {
    const navigates = (tags: ReadonlyArray<string>) =>
      shouldNavigateAfterThreadPark({
        threadKey: "local:t1",
        currentThreadKey: "local:t1",
        action: "settle",
        now: "2026-01-02T00:00:00.000Z",
        thread: hiddenAsSettled(threadWith({ id: "t1", tags })),
      });
    expect(navigates([HIDDEN_THREAD_TAG])).toBe(true);
    expect(navigates(["ops"])).toBe(false);
  });

  it("relabels Settle/Un-settle menu items to Hide/Unhide when enabled", () => {
    __setHiddenShelfEnabledForTests(true);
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

    const sidebarHide = buildSidebarThreadMenuItems(baseState);
    expect(sidebarHide.find((item) => item.id === "settle")?.label).toBe(
      SIDEBAR_HIDDEN_COPY.hideAction,
    );

    const sidebarUnhide = buildSidebarThreadMenuItems({ ...baseState, isSettled: true });
    expect(sidebarUnhide.find((item) => item.id === "unsettle")?.label).toBe(
      SIDEBAR_HIDDEN_COPY.unhideAction,
    );

    const headerHide = buildThreadActionMenuItems(baseState);
    expect(headerHide.find((item) => item.id === "settle")).toMatchObject({
      label: SIDEBAR_HIDDEN_COPY.hideThreadAction,
      icon: "eye-off",
    });
  });
});
