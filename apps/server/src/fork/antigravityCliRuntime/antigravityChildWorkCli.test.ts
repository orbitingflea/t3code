import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  readAntigravityChildrenAtWork,
  readAntigravityChildWork,
  readAntigravityExecutedModel,
  readAntigravityPendingReply,
  readAntigravitySubagentTranscript,
} from "../../provider/acp/AntigravityChildWork.ts";
import {
  autoApproved,
  CHILD,
  makeProfile,
  ROOT,
} from "../../provider/acp/AntigravityChildWork.testkit.ts";
import { profileAntigravityRuntimeState } from "./antigravityCliRuntime.ts";

it.layer(NodeServices.layer)("AntigravityChildWork CLI state container", (it) => {
  it.effect(
    "reads all five AntigravityChildWork readers from CLI state with symlinked containers and independent brain/conversations",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-cli-readers-" });
        const realBrain = path.join(tmp, "external-brain");
        const realConversations = path.join(tmp, "external-conversations");
        const cliRoot = path.join(tmp, "home", ".gemini");
        yield* fs.makeDirectory(path.join(cliRoot, "antigravity-cli"), { recursive: true });
        yield* fs.makeDirectory(realBrain, { recursive: true });
        yield* fs.makeDirectory(realConversations, { recursive: true });
        yield* fs.symlink(realBrain, path.join(cliRoot, "antigravity-cli", "brain"));
        yield* fs.symlink(
          realConversations,
          path.join(cliRoot, "antigravity-cli", "conversations"),
        );

        const cliState = { root: cliRoot, appFolder: "antigravity-cli" as const };
        const writeBrain = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(realBrain, ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };

        // 1. Detached subagent + child transcript + root transcript + unread high-priority wake.
        yield* writeBrain(
          [ROOT, ".system_generated", "subagents", `${CHILD}.json`],
          JSON.stringify({
            conversationId: CHILD,
            subagentDescriptor: { typeName: "research", role: "CLI Worker" },
            state: "SUBAGENT_STATE_ALIVE",
          }),
        );
        yield* writeBrain(
          [CHILD, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            sender: ROOT,
            content: "Inspect CLI state",
            sourceMetadata: {
              tool: { conversationId: ROOT, toolCall: { id: "call_cli", name: "invoke_subagent" } },
            },
          }),
        );
        yield* writeBrain(
          [CHILD, ".system_generated", "logs", "transcript.jsonl"],
          [{ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "cli done" }]
            .map((line) => JSON.stringify(line))
            .join("\n") + "\n",
        );
        yield* writeBrain(
          [ROOT, ".system_generated", "logs", "transcript.jsonl"],
          [
            {
              step_index: 0,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              model: "gemini-3.5-pro",
              content: "root reply",
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n") + "\n",
        );
        yield* writeBrain(
          [ROOT, ".system_generated", "messages", "wake.json"],
          JSON.stringify({ id: "wake", priority: "MESSAGE_PRIORITY_HIGH", sender: "system" }),
        );

        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: cliState,
            rootSessionId: ROOT,
            toolCallIds: ["call_cli"],
          }),
        ).toEqual({ atWork: ["call_cli"], ended: [], parked: [] });
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: cliState, sessionId: ROOT }),
        ).toBe(true);
        expect(
          yield* readAntigravityExecutedModel({ profileDirectory: cliState, sessionId: ROOT }),
        ).toBe("gemini-3.5-pro");
        const cliTranscript = yield* readAntigravitySubagentTranscript({
          profileDirectory: cliState,
          rootSessionId: ROOT,
          nativeTaskId: "call_cli",
          launch: { title: "CLI Worker", prompt: "Inspect CLI state" },
          siblings: [],
          finalize: true,
        });
        expect(cliTranscript.entries.map((entry) => entry.kind)).toEqual(["assistant_message"]);

        // Removing conversations/ still allows detached subagents/ reads in both child work & transcript.
        yield* fs.remove(path.join(cliRoot, "antigravity-cli", "conversations"));
        const detachedOnly = yield* readAntigravityChildWork({
          profileDirectory: cliState,
          rootSessionId: ROOT,
          nativeTaskId: "call_cli",
          launch: { title: "CLI Worker", prompt: "Inspect CLI state" },
          siblings: [],
        });
        expect(detachedOnly.map((child) => child.conversationId)).toEqual([CHILD]);
        expect(
          (yield* readAntigravitySubagentTranscript({
            profileDirectory: cliState,
            rootSessionId: ROOT,
            nativeTaskId: "call_cli",
            launch: { title: "CLI Worker", prompt: "Inspect CLI state" },
            siblings: [],
            finalize: true,
          })).entries.length,
        ).toBe(1);

        // Absent brain/ still allows reading children from conversations/<rootSessionId>.db.
        const dbOnlyProfile = yield* makeProfile({ steps: autoApproved });
        yield* fs.remove(path.join(dbOnlyProfile.profile, "antigravity-acp", "brain"), {
          recursive: true,
        });
        const fromDbOnly = yield* readAntigravityChildWork({
          profileDirectory: profileAntigravityRuntimeState(dbOnlyProfile.profile),
          rootSessionId: ROOT,
          nativeTaskId: `${ROOT}:1`,
          launch: { title: null, prompt: "Readme check" },
          siblings: [],
        });
        expect(fromDbOnly).toMatchObject([
          { conversationId: CHILD, steps: null, truncated: false },
        ]);

        // Symlink below CLI brain/ is still rejected.
        const outsideTranscript = path.join(tmp, "outside.jsonl");
        yield* fs.writeFileString(
          outsideTranscript,
          `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", model: "evil-model" })}\n`,
        );
        const linkedRootSession = "11111111-1111-4000-8000-111111111111";
        yield* fs.makeDirectory(
          path.join(realBrain, linkedRootSession, ".system_generated", "logs"),
          { recursive: true },
        );
        yield* fs.symlink(
          outsideTranscript,
          path.join(realBrain, linkedRootSession, ".system_generated", "logs", "transcript.jsonl"),
        );
        expect(
          yield* readAntigravityExecutedModel({
            profileDirectory: cliState,
            sessionId: linkedRootSession,
          }),
        ).toBeUndefined();

        // Managed antigravity-acp still rejects symlinked brain/.
        const managedRoot = path.join(tmp, "managed");
        yield* fs.makeDirectory(path.join(managedRoot, "antigravity-acp"), { recursive: true });
        yield* fs.symlink(realBrain, path.join(managedRoot, "antigravity-acp", "brain"));
        expect(
          yield* readAntigravityExecutedModel({
            profileDirectory: profileAntigravityRuntimeState(managedRoot),
            sessionId: ROOT,
          }),
        ).toBeUndefined();
      }),
  );
});
