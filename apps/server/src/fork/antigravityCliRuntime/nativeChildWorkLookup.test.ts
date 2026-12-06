// @effect-diagnostics nodeBuiltinImport:off -- fixtures write a native session database and log URI.
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as NativeChildWorkQuery from "../../orchestration-v2/NativeChildWorkQuery.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  describeAntigravitySubagentLaunches,
} from "../../provider/acp/AntigravityChildWork.ts";
import {
  CHILD,
  invokeStep,
  LAUNCH,
  makeProfile,
  ROOT,
} from "../../provider/acp/AntigravityChildWork.testkit.ts";
import { resolveAntigravityInstanceDirectories } from "../../provider/antigravityAuthSupport.ts";
import { writeAntigravitySessionState } from "./antigravityCliRuntime.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const childThreadId = ThreadId.make("thread-child");
const launch = describeAntigravitySubagentLaunches([LAUNCH]);

const baseRecords = {
  thread: {
    id: childThreadId,
    creationSource: "provider",
    lineage: { parentThreadId: "thread-parent", relationshipToParent: "subagent" },
    forkedFrom: { type: "node", nodeId: "subagent-new" },
  },
  subagents: [
    {
      id: "subagent-new",
      childThreadId,
      driver: "antigravity",
      origin: "provider_native",
      providerInstanceId: instanceId,
      runId: "run-root",
      nativeTaskRef: { nativeId: "35bea692fa95447fbdae6333fec5515f" },
      ...launch,
    },
    {
      id: "subagent-old",
      childThreadId: "thread-old",
      driver: "antigravity",
      origin: "provider_native",
      providerInstanceId: instanceId,
      runId: "run-other",
      nativeTaskRef: { nativeId: "0ld" },
      title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
      prompt: "Running",
    },
  ],
  runs: [
    { id: "run-root", providerThreadId: "provider-root", activeAttemptId: "attempt-root" },
    { id: "run-other", providerThreadId: "provider-other", activeAttemptId: null },
  ],
  attempts: [{ id: "attempt-root", nativeThreadId: ROOT }],
  providerThreads: [
    {
      id: "provider-root",
      providerInstanceId: instanceId,
      nativeThreadRef: { nativeId: ROOT },
    },
    {
      id: "provider-other",
      providerInstanceId: instanceId,
      nativeThreadRef: { nativeId: "00000000-0000-4000-8000-000000000000" },
    },
  ],
};

const queryWithRecords = (records: unknown) =>
  Effect.gen(function* () {
    const query = yield* NativeChildWorkQuery.NativeChildWorkQuery;
    return yield* query.getNativeChildWork({ threadId: childThreadId });
  }).pipe(
    Effect.provide(
      NativeChildWorkQuery.layer.pipe(
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadRecords: () => Effect.succeed(records as never),
          }),
        ),
      ),
    ),
  );

const makeCliChildProfile = (cliRoot: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cliDir = path.join(cliRoot, "antigravity-cli");
    const tempManaged = yield* makeProfile({
      steps: (logUri) => [
        [
          2,
          127,
          invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
        ],
      ],
    });
    yield* fs.makeDirectory(cliRoot, { recursive: true });
    yield* fs.rename(path.join(tempManaged.profile, "antigravity-acp"), cliDir);
    const movedTranscript = path.join(
      cliDir,
      "brain",
      CHILD,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const movedDbPath = path.join(cliDir, "conversations", `${ROOT}.db`);
    yield* fs.remove(movedDbPath);
    const db = new NodeSqlite.DatabaseSync(movedDbPath);
    try {
      db.exec(
        "CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, step_format integer NOT NULL DEFAULT 0, step_payload blob)",
      );
      db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)").run(
        2,
        127,
        invokeStep({
          callId: "x",
          launches: [LAUNCH],
          children: [{ id: CHILD, logUri: NodeURL.pathToFileURL(movedTranscript).href }],
        }),
      );
    } finally {
      db.close();
    }
    return cliDir;
  });

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "native-child-work-fork-" }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
)("nativeChildWorkLookup", (it) => {
  it.effect(
    "resolves owning attempt across steering_restart, uses recorded session state, and fails closed on corrupt state files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const customHome = yield* fs.makeTempDirectoryScoped({ prefix: "native-custom-home-" });
        const customRoot = path.join(customHome, ".gemini");
        yield* makeCliChildProfile(customRoot);

        yield* writeAntigravitySessionState({
          stateDir,
          sessionId: ROOT,
          state: { root: customRoot, appFolder: "antigravity-cli" },
        });

        // Two attempts on the same runId (initial attempt ran ROOT, steering_restart ran another session).
        const steeringRecords = {
          thread: {
            id: childThreadId,
            creationSource: "provider",
            lineage: { parentThreadId: "thread-parent", relationshipToParent: "subagent" },
            forkedFrom: { type: "node", nodeId: "subagent-attempt-1" },
          },
          subagents: [
            {
              id: "subagent-attempt-1",
              childThreadId,
              driver: "antigravity",
              origin: "provider_native",
              providerInstanceId: instanceId,
              runId: "run-steered",
              parentNodeId: "node-attempt-1",
              nativeTaskRef: { nativeId: "task-attempt-1" },
              ...launch,
            },
            {
              id: "subagent-attempt-2",
              childThreadId: "thread-attempt-2",
              driver: "antigravity",
              origin: "provider_native",
              providerInstanceId: instanceId,
              runId: "run-steered",
              parentNodeId: "node-attempt-2",
              nativeTaskRef: { nativeId: "task-attempt-2" },
              title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
              prompt: "Running",
            },
          ],
          runs: [
            {
              id: "run-steered",
              providerThreadId: "provider-root",
              activeAttemptId: "attempt-2",
            },
          ],
          attempts: [
            {
              id: "attempt-1",
              runId: "run-steered",
              rootNodeId: "node-attempt-1",
              providerThreadId: "provider-root",
              providerInstanceId: instanceId,
              nativeThreadId: ROOT,
            },
            {
              id: "attempt-2",
              runId: "run-steered",
              rootNodeId: "node-attempt-2",
              providerThreadId: "provider-root",
              providerInstanceId: instanceId,
              nativeThreadId: "22222222-2222-4000-8000-222222222222",
            },
          ],
          providerThreads: [
            {
              id: "provider-root",
              providerInstanceId: instanceId,
              nativeThreadRef: { nativeId: "22222222-2222-4000-8000-222222222222" },
            },
          ],
        };

        const found = yield* queryWithRecords(steeringRecords);
        expect(found.children.map((child) => child.conversationId)).toEqual([CHILD]);

        // Corrupt session state file fails closed instead of falling back to pre-PR probing.
        const stateDirEntries = yield* fs.readDirectory(
          path.join(stateDir, "antigravity-session-states"),
        );
        yield* fs.writeFileString(
          path.join(stateDir, "antigravity-session-states", stateDirEntries[0]!),
          "{not valid json",
        );
        const failed = yield* queryWithRecords(steeringRecords).pipe(Effect.result);
        expect(failed._tag).toBe("Failure");
      }),
  );

  it.effect(
    "probes managed then default CLI for pre-PR sessions even when managed DB is corrupt or symlinked to CLI",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const { profile } = yield* resolveAntigravityInstanceDirectories(stateDir, instanceId);
        // Remove any recorded session states from earlier tests in the shared layer.
        yield* fs.remove(path.join(stateDir, "antigravity-session-states"), {
          recursive: true,
          force: true,
        });

        const cliHome = yield* fs.makeTempDirectoryScoped({ prefix: "native-pre-pr-cli-" });
        const cliDir = yield* makeCliChildProfile(path.join(cliHome, ".gemini"));

        // Case 1: Managed DB is corrupt, CLI DB is valid -> falls through to CLI.
        yield* fs.remove(profile, { recursive: true, force: true });
        yield* fs.makeDirectory(path.join(profile, "antigravity-acp", "conversations"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(profile, "antigravity-acp", "conversations", `${ROOT}.db`),
          "not a sqlite database",
        );
        const fromCorruptManaged = yield* queryWithRecords(baseRecords).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOME: cliHome }),
          Effect.provideService(HostProcess.HomeDirectory, cliHome),
        );
        expect(fromCorruptManaged.children.map((child) => child.conversationId)).toEqual([CHILD]);

        // Case 2: Managed <profile>/antigravity-acp symlinks to CLI -> managed rejects symlink, falls through to CLI.
        yield* fs.remove(path.join(profile, "antigravity-acp"), { recursive: true, force: true });
        yield* fs.symlink(cliDir, path.join(profile, "antigravity-acp"));
        const fromSymlinkedManaged = yield* queryWithRecords(baseRecords).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { HOME: cliHome }),
          Effect.provideService(HostProcess.HomeDirectory, cliHome),
        );
        expect(fromSymlinkedManaged.children.map((child) => child.conversationId)).toEqual([CHILD]);
      }),
  );
});
