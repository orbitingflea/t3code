import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { voiceFastThreadIdOf } from "@t3tools/contracts/fork/voiceDuplex";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";
import { voiceToolVisible } from "./VoiceDuplexTools.ts";
import * as VoiceFastRuntimePolicy from "./voiceFastRuntimePolicy.ts";

const THREAD = ThreadId.make("thread-1");
const FAST = voiceFastThreadIdOf(THREAD);
const WORKSPACE = "/work/acme";

const modelSelection = { instanceId: ProviderInstanceId.make("antigravity"), model: "audio-model" };

const threadOf = (id: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id,
  projectId: ProjectId.make("project-1"),
  title: "Voice",
  providerInstanceId: modelSelection.instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: WORKSPACE,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const threadPolicy = Layer.succeed(
  RuntimePolicy.RuntimePolicyV2,
  RuntimePolicy.RuntimePolicyV2.of({
    resolve: () =>
      Effect.succeed(
        ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: WORKSPACE,
        }),
      ),
  }),
);

describe("fast voice agent limits", () => {
  it("offers it speech tools only, and the draft tool to nobody else", () => {
    const tools = [
      "voice_speak",
      "voice_release_draft",
      "voice_share_notes",
      "bash",
      "t3_thread_send",
    ];
    expect(tools.filter((tool) => voiceToolVisible(tool, FAST, "tool_only"))).toEqual([
      "voice_speak",
      "voice_release_draft",
    ]);
    expect(tools.filter((tool) => voiceToolVisible(tool, FAST, "prefix_speak_silent"))).toEqual([]);
    expect(tools.filter((tool) => voiceToolVisible(tool, THREAD, "tool_only"))).toEqual([
      "voice_speak",
      "voice_share_notes",
      "bash",
      "t3_thread_send",
    ]);
    expect(tools.filter((tool) => voiceToolVisible(tool, THREAD, "prefix_speak_silent"))).toEqual([
      "voice_share_notes",
      "bash",
      "t3_thread_send",
    ]);
  });

  it.effect("keeps it read-only and out of the workspace of a full-access thread", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (threadId: ThreadId) =>
        policy.resolve({ thread: threadOf(threadId, now), modelSelection });
      const fast = yield* resolve(FAST);
      expect(fast).toMatchObject({
        runtimeMode: "approval-required",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
      });
      expect(fast.cwd).not.toBe(WORKSPACE);
      expect(yield* resolve(THREAD)).toMatchObject({ runtimeMode: "full-access", cwd: WORKSPACE });
    }).pipe(
      Effect.provide(
        VoiceFastRuntimePolicy.layer.pipe(
          Layer.provide([
            threadPolicy,
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-voice-fast-" }),
          ]),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  );
});
