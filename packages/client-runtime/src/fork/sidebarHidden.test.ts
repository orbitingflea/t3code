import { assert, describe, it } from "@effect/vitest";
import { HIDDEN_THREAD_TAG } from "@t3tools/contracts/fork/sidebarHidden";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "../state/environmentShells.ts";
import { makeThreadTriageOutbox } from "../state/threadTriageOutbox.ts";
import { partitionThreadList } from "../state/threadList.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import {
  hideMatchesSeen,
  showHidden,
  showUnhidden,
  stripHiddenTagFromOptimisticPin,
} from "./sidebarHidden.ts";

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
  it.each([
    ["a listed", ["ops"]],
    ["an already hidden", ["ops", HIDDEN_THREAD_TAG]],
  ])("hiding %s thread clears pin, snooze, and active order keys at once", (_, tags) => {
    const pinned = makeShell({
      tags,
      pinnedAt: EARLIER,
      pinOrderKey: "a0",
      activeOrderKey: "b0",
      activeOrderAt: EARLIER,
      snoozedAt: EARLIER,
      snoozedUntil: NOW,
    });

    const hidden = showHidden(pinned, NOW, false);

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

    const unhidden = showUnhidden(legacySettled, NOW, false);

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

describe("Hide queued offline on a running thread", () => {
  const environmentId = EnvironmentId.make("environment-1");
  const running = makeShell({ status: "running", itemCount: 1, settledOverride: "active" });
  const worked = makeShell({ status: "completed", itemCount: 3 });
  const shellOf = (
    status: EnvironmentShellState["status"],
    thread: OrchestrationV2ThreadShell,
  ): EnvironmentShellState => ({
    ...EMPTY_SHELL_STATE,
    status,
    snapshot: Option.some({
      schemaVersion: 2,
      snapshotSequence: 1,
      projects: [],
      threads: [thread],
      archivedThreads: [],
    }),
  });

  it.effect.each([
    ["is sent after new work", running, worked, 1],
    ["gives way to a later pin", running, { ...worked, pinnedAt: NOW }, 0],
    [
      "is sent after a message clears snooze",
      makeShell({ itemCount: 1, snoozedUntil: NOW, snoozedAt: EARLIER }),
      makeShell({ status: "running", itemCount: 2, snoozedUntil: null, snoozedAt: null }),
      1,
    ],
    [
      "is sent after auto-settle and message reactivation",
      running,
      makeShell({ status: "running", itemCount: 2, unsettledAt: NOW }),
      1,
    ],
    ["gives way to a later snooze", running, { ...worked, snoozedUntil: NOW, snoozedAt: NOW }, 0],
    [
      "gives way to a later remote unhide",
      makeShell({ itemCount: 1 }),
      makeShell({ itemCount: 1, unsettledAt: NOW }),
      0,
    ],
    [
      "gives way to a later remote unsettle",
      makeShell({ itemCount: 1, settledOverride: "settled", settledAt: EARLIER }),
      makeShell({ itemCount: 1, settledOverride: "active", unsettledAt: NOW }),
      0,
    ],
  ] as const)("%s", ([, queued, onReconnect, expectedSends]) =>
    Effect.gen(function* () {
      const shell = yield* SubscriptionRef.make(shellOf("cached", queued));
      let sends = 0;
      const outbox = yield* makeThreadTriageOutbox({
        shells: { changes: () => SubscriptionRef.changes(shell) },
        runInLane: (_thread, effect) => effect,
        send: () => Effect.sync(() => void sends++),
        readFamily: () => Effect.die("unused"),
      });
      yield* outbox.queueWhenOffline(
        { environmentId, threadId: queued.id },
        { type: "hide" },
        Effect.fail(new EnvironmentRpcUnavailableError({ environmentId, message: "offline" })),
      );
      yield* SubscriptionRef.set(shell, shellOf("live", onReconnect));
      yield* outbox.queued(environmentId).pipe(
        Stream.filter((entries) => entries.length === 0),
        Stream.runHead,
      );
      assert.equal(sends, expectedSends);
    }).pipe(
      Effect.provideService(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size)),
      ),
    ),
  );

  it("accepts a legacy queued Hide seen string with raw timestamps and rejects invalid JSON", () => {
    const t = DateTime.toEpochMillis(NOW);
    const legacySeen = JSON.stringify([
      null,
      "idle",
      0,
      null,
      null,
      null,
      t,
      t,
      t,
      null,
      [null, null],
    ]);
    const liveSeen = JSON.stringify([
      "run-1",
      "completed",
      3,
      null,
      null,
      null,
      t,
      t,
      t,
      null,
      [null, null],
    ]);
    assert.isTrue(hideMatchesSeen(legacySeen, liveSeen));
    assert.isFalse(hideMatchesSeen("not-json", liveSeen));
  });
});
