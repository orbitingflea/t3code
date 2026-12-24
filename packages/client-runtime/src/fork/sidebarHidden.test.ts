import { assert, describe, it } from "@effect/vitest";
import { HIDDEN_THREAD_TAG } from "@t3tools/contracts/fork/sidebarHidden";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { partitionThreadList } from "../state/threadList.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import { applyOptimisticThreadTag, stripHiddenTagFromOptimisticPin } from "./sidebarHidden.ts";

const NOW = DateTime.makeUnsafe("2026-12-13T12:00:00.000Z");
const EARLIER = DateTime.makeUnsafe("2026-12-12T12:00:00.000Z");

function makeShell(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread 1",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    pullRequests: [],
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread-1"),
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: EARLIER,
    updatedAt: EARLIER,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    activeOrderAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    status: "idle",
    latestRun: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: null,
    pendingRuntimeRequest: null,
    pendingSubagentRequest: null,
    pendingBackgroundWork: null,
    pendingGuestMessageCount: 0,
    hasActionableProposedPlan: false,
    titleRegeneration: null,
    ...overrides,
  } as OrchestrationV2ThreadShell;
}

describe("client-runtime fork/sidebarHidden", () => {
  it("hides optimistically while clearing pin, snooze, and active order keys", () => {
    const pinned = makeShell({
      tags: ["ops"],
      pinnedAt: EARLIER,
      pinOrderKey: "a0",
      activeOrderKey: "b0",
      activeOrderAt: EARLIER,
      snoozedAt: EARLIER,
      snoozedUntil: NOW,
    });

    const hidden = applyOptimisticThreadTag(pinned, { tag: HIDDEN_THREAD_TAG, tagged: true }, NOW);

    assert.deepEqual(hidden.tags, ["ops", HIDDEN_THREAD_TAG]);
    assert.isNull(hidden.pinnedAt);
    assert.isNull(hidden.pinOrderKey);
    assert.isNull(hidden.activeOrderKey);
    assert.isNull(hidden.activeOrderAt);
    assert.isNull(hidden.snoozedAt);
    assert.isNull(hidden.snoozedUntil);
    assert.deepEqual(hidden.updatedAt, EARLIER);
  });

  it("unhides optimistically and clears legacy settledOverride", () => {
    const legacySettled = makeShell({
      tags: ["ops", HIDDEN_THREAD_TAG],
      settledOverride: "settled",
      settledAt: EARLIER,
    });

    const unhidden = applyOptimisticThreadTag(
      legacySettled,
      { tag: HIDDEN_THREAD_TAG, tagged: false },
      NOW,
    );

    assert.deepEqual(unhidden.tags, ["ops"]);
    assert.strictEqual(unhidden.settledOverride, "active");
    assert.isNull(unhidden.settledAt);
    assert.deepEqual(unhidden.unsettledAt, NOW);
  });

  it("strips t3:hidden when pinning optimistically", () => {
    const hidden = makeShell({ tags: ["ops", HIDDEN_THREAD_TAG] });
    const pinned = stripHiddenTagFromOptimisticPin(hidden);
    assert.deepEqual(pinned.tags, ["ops"]);

    const normal = makeShell({ tags: ["ops"] });
    assert.strictEqual(stripHiddenTagFromOptimisticPin(normal), normal);
  });

  it("lists a hidden thread with the settled ones, though its own state stays active", () => {
    const [thread] = previewThreads({
      environmentId: EnvironmentId.make("environment-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      now: DateTime.toEpochMillis(NOW),
      random: null,
    }).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));
    const hidden = { ...thread!, source: { ...thread!.source, tags: [HIDDEN_THREAD_TAG] } };

    const partition = partitionThreadList({
      threads: [hidden],
      now: DateTime.formatIso(NOW),
    });

    assert.deepEqual(partition.settledThreads, [hidden]);
    assert.deepEqual(partition.activeThreads, []);
  });
});
