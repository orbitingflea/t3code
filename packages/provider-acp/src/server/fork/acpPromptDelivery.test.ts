import { type OrchestrationV2AcpPromptDelivery, ProviderDriverKind } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  type AcpPromptHistoryReadMode,
  type AcpPromptHistorySnapshot,
  commitPromptDeliveryOnFinalize,
  mergeNativeMetadata,
  resolveOptedInPromptDeliveryParts,
  stripAcpPromptDelivery,
  verifyPromptDeliveryOnFinalize,
} from "./acpPromptDelivery.ts";

const antigravityDriver = ProviderDriverKind.make("antigravity");

const baseInstructionState = {
  interactionMode: "default" as const,
  hasT3Mcp: false,
  hasDeviceTools: false,
  canLinkPullRequests: false,
  canLinkIssues: false,
  supportsPlans: false,
  supportsSubagents: false,
};

const formatAppContext = (entry: { readonly key: string; readonly text: string }) =>
  `<external_${entry.key}>${entry.text}</external_${entry.key}>`;

describe("acpPromptDelivery", () => {
  it("strips acpPromptDelivery and merges nativeMetadata without leaking empty objects", () => {
    const delivery: OrchestrationV2AcpPromptDelivery = {
      historyEpoch: "1:2:-1:0",
      stepCursor: 0,
      historyDigest: "digest-0",
      runtimeInstructionsDigest: "rt-0",
    };
    assert.isNull(stripAcpPromptDelivery(null));
    assert.isNull(stripAcpPromptDelivery({ acpPromptDelivery: delivery }));
    assert.deepEqual(
      stripAcpPromptDelivery({ acpPromptDelivery: delivery, itemIdentityVersion: 2 }),
      { itemIdentityVersion: 2 },
    );
    assert.isNull(mergeNativeMetadata(null, undefined));
    assert.deepEqual(
      mergeNativeMetadata(
        { itemIdentityVersion: 2, title: "old" },
        { title: "new", acpPromptDelivery: delivery },
      ),
      { itemIdentityVersion: 2, title: "new", acpPromptDelivery: delivery },
    );
  });

  it.effect(
    "reuses verified digests on warm turns, resends on change or compaction, and commits/clears on finalize",
    () =>
      Effect.gen(function* () {
        const stored = new Map<string, OrchestrationV2AcpPromptDelivery | null>();
        const compactionMarkers = new Map<string, symbol>();
        const readModes: Array<AcpPromptHistoryReadMode | undefined> = [];

        const readEpoch = (
          _sessionId: string,
          mode?: AcpPromptHistoryReadMode,
        ): Effect.Effect<AcpPromptHistorySnapshot> => {
          readModes.push(mode);
          if (mode === undefined) {
            return Effect.succeed({ kind: "empty" });
          }
          if (mode.kind === "verifyPrompt") {
            return Effect.succeed({
              kind: "present",
              epoch: "1:10:-1:0",
              compacted: false,
              tipIdx: 2,
              verifiedPrompt: {
                stepCursor: 0,
                historyDigest: "hist-1",
                prefixMatches: false,
              },
            });
          }
          return Effect.succeed({
            kind: "present",
            epoch: "1:10:-1:0",
            compacted: false,
            tipIdx: 2,
            cursorStillValid: true,
          });
        };

        // Turn 1: sends runtime instructions and appContext, produces a baseline.
        const turn1 = yield* resolveOptedInPromptDeliveryParts({
          driver: antigravityDriver,
          sessionId: "sess-1",
          messageText: "hello",
          isNativeSlashCommand: false,
          attachmentBlocks: [],
          instructionState: baseInstructionState,
          runtimeInstructions: "runtime-v1",
          appContext: [{ key: "board", text: "ctx-v1" }],
          trimPromptText: false,
          formatAppContextEntry: formatAppContext,
          readPromptHistoryEpoch: readEpoch,
          getStoredDelivery: (sid) => stored.get(sid) ?? null,
          clearStoredDelivery: (sid) => {
            stored.set(sid, null);
          },
          getCompactionMarker: (sid) => compactionMarkers.get(sid),
        });
        assert.equal(turn1.appContextEntries.length, 1);
        assert.isDefined(turn1.deliveryBaseline);
        assert.deepEqual(readModes, [undefined]);

        const after1 = yield* verifyPromptDeliveryOnFinalize({
          isOptedIn: true,
          readPromptHistoryEpoch: readEpoch,
          nativeThreadId: "sess-1",
          runtime: undefined,
          settledStatus: "completed",
          interrupted: false,
          interruptRequested: false,
          threadDisposition: "reusable",
          runtimeRestartRequired: false,
          promptSequence: 1,
          baseline: turn1.deliveryBaseline,
        });
        commitPromptDeliveryOnFinalize({
          sessionId: "sess-1",
          settledStatus: "completed",
          interrupted: false,
          interruptRequested: false,
          threadDisposition: "reusable",
          runtimeRestartRequired: false,
          promptSequence: 1,
          baseline: turn1.deliveryBaseline,
          currentDeliveryBaseline: turn1.deliveryBaseline,
          after: after1,
          getCompactionMarker: (sid) => compactionMarkers.get(sid),
          deleteCompactionMarker: (sid) => {
            compactionMarkers.delete(sid);
          },
          setStoredDelivery: (sid, delivery) => {
            stored.set(sid, delivery);
          },
        });
        const committed = stored.get("sess-1");
        assert.isNotNull(committed);
        assert.equal(committed?.historyEpoch, "1:10:-1:0");
        assert.equal(committed?.stepCursor, 0);
        assert.equal(committed?.historyDigest, "hist-1");
        assert.isDefined(committed?.runtimeInstructionsDigest);
        assert.isDefined(committed?.appContext?.board);

        // Turn 2 with unchanged runtimeInstructions + appContext omits both.
        const turn2 = yield* resolveOptedInPromptDeliveryParts({
          driver: antigravityDriver,
          sessionId: "sess-1",
          messageText: "follow-up",
          isNativeSlashCommand: false,
          attachmentBlocks: [],
          instructionState: baseInstructionState,
          runtimeInstructions: "runtime-v1",
          appContext: [{ key: "board", text: "ctx-v1" }],
          trimPromptText: false,
          formatAppContextEntry: formatAppContext,
          readPromptHistoryEpoch: readEpoch,
          getStoredDelivery: (sid) => stored.get(sid) ?? null,
          clearStoredDelivery: (sid) => {
            stored.set(sid, null);
          },
          getCompactionMarker: (sid) => compactionMarkers.get(sid),
        });
        assert.equal(turn2.appContextEntries.length, 0);
        assert.deepEqual(turn2.prompt, [{ type: "text", text: "follow-up" }]);

        // Clean unsteered continuation (promptSequence === 0) leaves stored delivery untouched.
        commitPromptDeliveryOnFinalize({
          sessionId: "sess-1",
          settledStatus: "completed",
          interrupted: false,
          interruptRequested: false,
          threadDisposition: "reusable",
          runtimeRestartRequired: false,
          promptSequence: 0,
          baseline: undefined,
          currentDeliveryBaseline: undefined,
          after: undefined,
          getCompactionMarker: (sid) => compactionMarkers.get(sid),
          deleteCompactionMarker: (sid) => {
            compactionMarkers.delete(sid);
          },
          setStoredDelivery: (sid, delivery) => {
            stored.set(sid, delivery);
          },
        });
        assert.strictEqual(stored.get("sess-1"), committed);

        // Concurrent baseline invalidation (e.g. steer/interrupt) clears stored delivery on commit.
        commitPromptDeliveryOnFinalize({
          sessionId: "sess-1",
          settledStatus: "completed",
          interrupted: false,
          interruptRequested: false,
          threadDisposition: "reusable",
          runtimeRestartRequired: false,
          promptSequence: 1,
          baseline: turn2.deliveryBaseline,
          currentDeliveryBaseline: undefined,
          after: after1,
          getCompactionMarker: (sid) => compactionMarkers.get(sid),
          deleteCompactionMarker: (sid) => {
            compactionMarkers.delete(sid);
          },
          setStoredDelivery: (sid, delivery) => {
            stored.set(sid, delivery);
          },
        });
        assert.isNull(stored.get("sess-1"));
      }),
  );

  it.effect(
    "skips DB read on slash commands and drops deliveryBaseline when DB is unreadable",
    () =>
      Effect.gen(function* () {
        let reads = 0;
        const stored = new Map<string, OrchestrationV2AcpPromptDelivery | null>();
        const slash = yield* resolveOptedInPromptDeliveryParts({
          driver: antigravityDriver,
          sessionId: "sess-2",
          messageText: "/compact",
          isNativeSlashCommand: true,
          attachmentBlocks: [],
          instructionState: baseInstructionState,
          runtimeInstructions: "runtime-v1",
          appContext: [{ key: "board", text: "ctx" }],
          trimPromptText: true,
          formatAppContextEntry: formatAppContext,
          readPromptHistoryEpoch: () => {
            reads += 1;
            return Effect.succeed({ kind: "unreadable" });
          },
          getStoredDelivery: (sid) => stored.get(sid) ?? null,
          clearStoredDelivery: (sid) => {
            stored.set(sid, null);
          },
          getCompactionMarker: () => undefined,
        });
        assert.equal(reads, 0);
        assert.isUndefined(slash.deliveryBaseline);
        assert.deepEqual(slash.prompt, [{ type: "text", text: "/compact" }]);

        const unreadable = yield* resolveOptedInPromptDeliveryParts({
          driver: antigravityDriver,
          sessionId: "sess-2",
          messageText: "hello",
          isNativeSlashCommand: false,
          attachmentBlocks: [],
          instructionState: baseInstructionState,
          runtimeInstructions: "runtime-v1",
          appContext: undefined,
          trimPromptText: false,
          formatAppContextEntry: formatAppContext,
          readPromptHistoryEpoch: () => {
            reads += 1;
            return Effect.succeed({ kind: "unreadable" });
          },
          getStoredDelivery: (sid) => stored.get(sid) ?? null,
          clearStoredDelivery: (sid) => {
            stored.set(sid, null);
          },
          getCompactionMarker: () => undefined,
        });
        assert.equal(reads, 1);
        assert.isUndefined(unreadable.deliveryBaseline);
        assert.isNull(stored.get("sess-2"));
      }),
  );
});
