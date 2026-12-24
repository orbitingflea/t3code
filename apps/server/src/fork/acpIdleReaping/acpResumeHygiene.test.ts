import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilities,
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeAntigravityAcpAdapterFlavor } from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

const DRIVER = ProviderDriverKind.make("acp-test");
const INSTANCE_ID = ProviderInstanceId.make("acp-resume-hygiene-test");
const MODEL_SELECTION = { instanceId: INSTANCE_ID, model: "gemini-test" };
const RUNTIME_POLICY = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
});

const withoutProfileHooks = ({
  onTurnRuntimeReady: _onTurnRuntimeReady,
  watchPromptOutcome: _watchPromptOutcome,
  readPromptHistoryEpoch: _readPromptHistoryEpoch,
  subagentsOutlivingPrompt: _subagentsOutlivingPrompt,
  toolMayChangeOutlivingSubagents: _toolMayChangeOutlivingSubagents,
  readSubagentTranscript: _readSubagentTranscript,
  hasPendingReply: _hasPendingReply,
  executedModel: _executedModel,
  ...profileless
}: AcpAdapterFlavor): AcpAdapterFlavor => profileless;

function makeInit(options: {
  readonly name?: string;
  readonly version?: string;
  readonly protocolVersion?: number;
  readonly loadSession?: boolean;
  readonly resume?: boolean;
  readonly close?: boolean;
}): EffectAcpSchema.InitializeResponse {
  return {
    protocolVersion: options.protocolVersion ?? 1,
    agentInfo: {
      name: options.name ?? "test-agent",
      version: options.version ?? "1.0.0",
    },
    agentCapabilities: {
      ...(options.loadSession === true ? { loadSession: true } : {}),
      ...(options.resume === true || options.close === true
        ? {
            sessionCapabilities: {
              ...(options.resume === true ? { resume: {} } : {}),
              ...(options.close === true ? { close: {} } : {}),
            },
          }
        : {}),
    },
  };
}

function makeFakeAcpRuntime(options: {
  readonly sessionId: string;
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  readonly onInitialized?: AcpAdapterRuntimeInput["onInitialized"];
  readonly onStart?: () => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntimeStartResult,
    EffectAcpErrors.AcpError
  >;
  readonly onLoadSession?: (
    sessionId: string,
  ) => Effect.Effect<AcpSessionRuntime.AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly onResumeSession?: (
    sessionId: string,
  ) => Effect.Effect<AcpSessionRuntime.AcpSessionRuntimeStartResult, EffectAcpErrors.AcpError>;
  readonly onCloseSession?: () => Effect.Effect<
    EffectAcpSchema.CloseSessionResponse,
    EffectAcpErrors.AcpError
  >;
  readonly onPrompt?: () => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
}): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  let initialized = false;
  let started = false;
  const runInitialize = Effect.gen(function* () {
    if (!initialized) {
      initialized = true;
      yield* options.onInitialized?.(options.initializeResult) ?? Effect.void;
    }
    return options.initializeResult;
  });
  const makeSetup = (sessionId: string): AcpSessionRuntime.AcpSessionRuntimeStartResult => ({
    sessionId,
    modelConfigId: "model",
    initializeResult: options.initializeResult,
    sessionSetupResult: {
      sessionId,
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gemini-test",
          options: [{ value: "gemini-test", name: "Gemini Test" }],
        },
      ],
    },
  });

  return {
    handleRequestPermission: () => Effect.void,
    handleElicitation: () => Effect.void,
    handleElicitationComplete: () => Effect.void,
    handleReadTextFile: () => Effect.void,
    handleWriteTextFile: () => Effect.void,
    handleCreateTerminal: () => Effect.void,
    handleTerminalOutput: () => Effect.void,
    handleTerminalWaitForExit: () => Effect.void,
    handleTerminalKill: () => Effect.void,
    handleTerminalRelease: () => Effect.void,
    handleSessionUpdate: () => Effect.void,
    handleMcpConnect: () => Effect.void,
    handleMcpMessage: () => Effect.void,
    handleMcpNotification: () => Effect.void,
    handleMcpDisconnect: () => Effect.void,
    handleUnknownExtRequest: () => Effect.void,
    handleUnknownExtNotification: () => Effect.void,
    handleExtRequest: () => Effect.void,
    handleExtNotification: () => Effect.void,
    initialize: () => runInitialize,
    authenticate: () => Effect.void,
    newSession: () =>
      Effect.gen(function* () {
        yield* runInitialize;
        const result =
          options.onStart !== undefined ? yield* options.onStart() : makeSetup(options.sessionId);
        started = true;
        return result;
      }),
    start: () =>
      Effect.gen(function* () {
        yield* runInitialize;
        const result =
          options.onStart !== undefined ? yield* options.onStart() : makeSetup(options.sessionId);
        started = true;
        return result;
      }),
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    getModeState: Effect.undefined,
    getConfigOptions: Effect.succeed([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-test",
        options: [{ value: "gemini-test", name: "Gemini Test" }],
      },
    ]),
    configOptionChanges: Stream.empty,
    loadSession: (sessionId) =>
      Effect.gen(function* () {
        yield* runInitialize;
        const result =
          options.onLoadSession !== undefined
            ? yield* options.onLoadSession(sessionId)
            : makeSetup(sessionId);
        started = true;
        return result;
      }),
    resumeSession: (sessionId) =>
      Effect.gen(function* () {
        yield* runInitialize;
        const result =
          options.onResumeSession !== undefined
            ? yield* options.onResumeSession(sessionId)
            : makeSetup(sessionId);
        started = true;
        return result;
      }),
    forkSession: () => Effect.die("unused"),
    listSessions: () => Effect.die("unused"),
    closeSession: () => {
      if (options.onCloseSession !== undefined) {
        return options.onCloseSession();
      }
      if (!started) {
        return Effect.fail(
          new EffectAcpErrors.AcpTransportError({
            detail: "ACP session runtime has not been started",
            cause: "ACP session runtime has not been started",
          }),
        );
      }
      if (options.initializeResult.agentCapabilities?.sessionCapabilities?.close == null) {
        return Effect.fail(
          new EffectAcpErrors.AcpRequestError({
            code: -32601,
            method: "session/close",
            errorMessage: "ACP agent does not advertise session/close support",
          }),
        );
      }
      return Effect.succeed({});
    },
    deleteSession: () => Effect.die("unused"),
    listProviders: Effect.die("unused"),
    setProvider: () => Effect.die("unused"),
    disableProvider: () => Effect.die("unused"),
    logout: Effect.die("unused"),
    prompt: () =>
      options.onPrompt !== undefined
        ? options.onPrompt()
        : Effect.succeed({ stopReason: "end_turn" }),
    cancel: Effect.void,
    setMode: () => Effect.succeed({}),
    setSessionModel: () => Effect.succeed({}),
    setModel: () => Effect.void,
    setConfigOption: () => Effect.succeed({ configOptions: [] }),
    request: () => Effect.die("unused"),
    notify: () => Effect.void,
  };
}

function makeTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly ordinal: number;
  readonly text: string;
}): ProviderAdapter.ProviderAdapterTurnInput {
  return {
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId: ProjectId.make("project-hygiene"),
      title: "ACP hygiene",
      providerInstanceId: INSTANCE_ID,
      modelSelection: MODEL_SELECTION,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: input.providerThread.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    threadId: input.threadId,
    runId: RunId.make(`run-${input.ordinal}`),
    runOrdinal: input.ordinal,
    providerTurnOrdinal: input.ordinal,
    attemptId: RunAttemptId.make(`attempt-${input.ordinal}`),
    rootNodeId: NodeId.make(`node-${input.ordinal}`),
    providerThread: input.providerThread,
    message: {
      messageId: MessageId.make(`msg-${input.ordinal}`),
      text: input.text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: MODEL_SELECTION,
    runtimePolicy: RUNTIME_POLICY,
  };
}

const tinyAcpV1AgentScript = `
const readline = require("node:readline");
const caps = JSON.parse(process.env.TEST_ACP_CAPS || "{}");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "tiny-acp", version: "1.0.0" },
        agentCapabilities: caps,
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "tiny-session-1" },
    }) + "\\n");
    return;
  }
  if (msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: "unexpected method " + msg.method },
  }) + "\\n");
});
`;

describe("AcpSessionRuntime resume dispatch and fail-closed closeSession", () => {
  it.live(
    "attaches method to synthetic -32601 in resume-only mode without falling back to session/load",
    () => {
      const requestedMethods: Array<string> = [];
      return Effect.gen(function* () {
        const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;
        const error = yield* runtime.start().pipe(Effect.flip);
        assert.equal(error._tag, "AcpRequestError");
        if (error._tag === "AcpRequestError") {
          assert.equal(error.code, -32601);
          assert.equal(error.method, "session/resume");
        }
        assert.deepEqual(requestedMethods, ["initialize"]);
      }).pipe(
        Effect.provide(
          AcpSessionRuntime.layer({
            spawn: {
              command: process.execPath,
              args: ["-e", tinyAcpV1AgentScript],
              env: { TEST_ACP_CAPS: JSON.stringify({ loadSession: true }) },
            },
            cwd: process.cwd(),
            resumeSessionId: "existing-session",
            resumeMethod: "resume",
            clientInfo: { name: "t3-test", version: "0.0.0" },
            requestLogger: (event) =>
              Effect.sync(() => {
                if (event.status === "started") {
                  requestedMethods.push(event.method);
                }
              }),
          }),
        ),
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
    },
  );

  it.live(
    "fails closed on closeSession when unstarted or when sessionCapabilities.close is absent without waking or sending session/close",
    () =>
      Effect.gen(function* () {
        const startedRequests: Array<string> = [];
        const layer = AcpSessionRuntime.layer({
          spawn: {
            command: process.execPath,
            args: ["-e", tinyAcpV1AgentScript],
            env: { TEST_ACP_CAPS: JSON.stringify({ loadSession: true }) },
          },
          cwd: process.cwd(),
          clientInfo: { name: "t3-test", version: "0.0.0" },
          requestLogger: (event) =>
            Effect.sync(() => {
              if (event.status === "started") {
                startedRequests.push(event.method);
              }
            }),
        });

        yield* Effect.gen(function* () {
          const runtime = yield* AcpSessionRuntime.AcpSessionRuntime;

          // 1. Unstarted closeSession fails with AcpTransportError and never calls initialize/session/new/session/close.
          const unstartedError = yield* runtime.closeSession().pipe(Effect.flip);
          assert.equal(unstartedError._tag, "AcpTransportError");
          assert.deepEqual(startedRequests, []);

          // 2. Started without sessionCapabilities.close fails with -32601 and never sends session/close.
          yield* runtime.start();
          const unsupportedError = yield* runtime.closeSession().pipe(Effect.flip);
          assert.equal(unsupportedError._tag, "AcpRequestError");
          if (unsupportedError._tag === "AcpRequestError") {
            assert.equal(unsupportedError.code, -32601);
            assert.equal(unsupportedError.method, "session/close");
          }
          assert.deepEqual(startedRequests, ["initialize", "session/new"]);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AcpAdapter dynamic canResumeAfterRestart & capability hygiene", () => {
  it.effect(
    "Antigravity flavor sets resumeMethod=resume so load-only agents report canResumeAfterRestart=false",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const digest = yield* Digest.Digest;
        const random = yield* SecureRandom.SecureRandom;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-resume-mode-" });
        const observedInputs: Array<
          Pick<AcpAdapterRuntimeInput, "resumeMethod" | "onInitialized">
        > = [];

        const baseFlavor = withoutProfileHooks(
          makeAntigravityAcpAdapterFlavor({
            instanceId: INSTANCE_ID,
            profileDirectory: tmp,
            selfInvocation: yield* resolveSelfInvocation(),
            makeRuntime: (runtimeInput) =>
              Effect.sync(() => {
                observedInputs.push(runtimeInput);
                return makeFakeAcpRuntime({
                  sessionId: "ag-load-only-1",
                  initializeResult: makeInit({
                    name: "agy",
                    version: "1.5.0",
                    loadSession: true,
                    resume: false,
                  }),
                  onInitialized: runtimeInput.onInitialized,
                });
              }),
            withProcess: (_stop, task) => task,
            defaultModel: Effect.undefined,
            digest,
            random,
            fileSystem: fs,
            path,
            host,
          }),
        );
        assert.equal(baseFlavor.resumeMethod, "resume");

        const adapter = yield* makeAcpAdapter({
          instanceId: INSTANCE_ID,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: baseFlavor,
        });
        const session = yield* adapter.openSession({
          threadId: ThreadId.make("thread-ag-load-only"),
          providerSessionId: ProviderSessionId.make("session-ag-load-only"),
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });
        assert.equal(observedInputs[0]?.resumeMethod, "resume");
        assert.equal(session.canResumeAfterRestart, false);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "records -32601 on initial fallback for same fingerprint, ignores -32002, and clears old rejection when fallback commits a new fingerprint",
    () =>
      Effect.gen(function* () {
        const sameFpInit = makeInit({
          name: "agy",
          version: "1.5.23",
          loadSession: true,
          resume: true,
        });
        const upgradedFpInit = makeInit({
          name: "agy",
          version: "1.5.24",
          loadSession: true,
          resume: true,
        });

        // Case 1: initial -32601 on same fingerprint -> fallback succeeds and canResumeAfterRestart is false.
        let spawnCount = 0;
        const adapterSameFp = yield* makeAcpAdapter({
          instanceId: INSTANCE_ID,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: DRIVER,
            resumeMethod: "resume",
            capabilities: AcpProviderCapabilities,
            makeRuntime: (runtimeInput) =>
              Effect.sync(() => {
                spawnCount += 1;
                const isFirst = spawnCount === 1;
                return makeFakeAcpRuntime({
                  sessionId: isFirst ? "old-sess" : "new-sess-1",
                  initializeResult: sameFpInit,
                  onInitialized: runtimeInput.onInitialized,
                  ...(isFirst
                    ? {
                        onStart: () =>
                          Effect.fail(
                            new EffectAcpErrors.AcpRequestError({
                              code: -32601,
                              method: "session/resume",
                              errorMessage: "session/resume not implemented",
                            }),
                          ),
                      }
                    : {}),
                });
              }),
          },
        });
        const sessionSameFp = yield* adapterSameFp.openSession({
          threadId: ThreadId.make("thread-init-32601-same-fp"),
          providerSessionId: ProviderSessionId.make("ps-init-32601-same-fp"),
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
          initialNativeThreadId: "old-sess",
        });
        assert.equal(sessionSameFp.canResumeAfterRestart, false);

        // Case 2: initial -32002 (not found) -> fallback succeeds and canResumeAfterRestart stays true.
        let notFoundSpawns = 0;
        const adapterNotFound = yield* makeAcpAdapter({
          instanceId: INSTANCE_ID,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: DRIVER,
            resumeMethod: "resume",
            capabilities: AcpProviderCapabilities,
            makeRuntime: (runtimeInput) =>
              Effect.sync(() => {
                notFoundSpawns += 1;
                const isFirst = notFoundSpawns === 1;
                return makeFakeAcpRuntime({
                  sessionId: isFirst ? "missing-sess" : "new-sess-2",
                  initializeResult: sameFpInit,
                  onInitialized: runtimeInput.onInitialized,
                  ...(isFirst
                    ? {
                        onStart: () =>
                          Effect.fail(
                            new EffectAcpErrors.AcpRequestError({
                              code: -32002,
                              method: "session/resume",
                              errorMessage: "session not found",
                            }),
                          ),
                      }
                    : {}),
                });
              }),
          },
        });
        const sessionNotFound = yield* adapterNotFound.openSession({
          threadId: ThreadId.make("thread-init-32002"),
          providerSessionId: ProviderSessionId.make("ps-init-32002"),
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
          initialNativeThreadId: "missing-sess",
        });
        assert.equal(sessionNotFound.canResumeAfterRestart, true);

        // Case 3: initial -32601 on v1.5.23, fallback boots v1.5.24 -> new fingerprint prunes old rejection.
        let upgradeSpawns = 0;
        const adapterUpgraded = yield* makeAcpAdapter({
          instanceId: INSTANCE_ID,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: DRIVER,
            resumeMethod: "resume",
            capabilities: AcpProviderCapabilities,
            makeRuntime: (runtimeInput) =>
              Effect.sync(() => {
                upgradeSpawns += 1;
                const isFirst = upgradeSpawns === 1;
                return makeFakeAcpRuntime({
                  sessionId: isFirst ? "old-sess" : "new-sess-3",
                  initializeResult: isFirst ? sameFpInit : upgradedFpInit,
                  onInitialized: runtimeInput.onInitialized,
                  ...(isFirst
                    ? {
                        onStart: () =>
                          Effect.fail(
                            new EffectAcpErrors.AcpRequestError({
                              code: -32601,
                              method: "session/resume",
                              errorMessage: "session/resume not implemented",
                            }),
                          ),
                      }
                    : {}),
                });
              }),
          },
        });
        const sessionUpgraded = yield* adapterUpgraded.openSession({
          threadId: ThreadId.make("thread-init-32601-upgraded"),
          providerSessionId: ProviderSessionId.make("ps-init-32601-upgraded"),
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
          initialNativeThreadId: "old-sess",
        });
        assert.equal(sessionUpgraded.canResumeAfterRestart, true);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "tracks -32601 in activateSession, preserves resume rejection across readThreadSnapshot load success, and ignores authenticate -32601",
    () =>
      Effect.gen(function* () {
        const init = makeInit({
          name: "agy",
          version: "1.5.23",
          loadSession: true,
          resume: true,
        });
        let resumeErrorMethod: "authenticate" | "session/resume" = "authenticate";

        const adapter = yield* makeAcpAdapter({
          instanceId: INSTANCE_ID,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: DRIVER,
            resumeMethod: "resume",
            capabilities: AcpProviderCapabilities,
            makeRuntime: (runtimeInput) =>
              Effect.sync(() =>
                makeFakeAcpRuntime({
                  sessionId: "sess-1",
                  initializeResult: init,
                  onInitialized: runtimeInput.onInitialized,
                  onResumeSession: () =>
                    Effect.fail(
                      new EffectAcpErrors.AcpRequestError({
                        code: -32601,
                        method: resumeErrorMethod,
                        errorMessage: `${resumeErrorMethod} unsupported`,
                      }),
                    ),
                }),
              ),
          },
        });

        const threadId = ThreadId.make("thread-activate-snapshot");
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("ps-activate-snapshot"),
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });
        assert.equal(session.canResumeAfterRestart, true);

        const otherThread: OrchestrationV2ProviderThread = {
          ...providerThread,
          nativeThreadRef: { ...providerThread.nativeThreadRef!, nativeId: "sess-other" },
        };

        // 1. authenticate -32601 must not mark session/resume rejected.
        const authExit = yield* session
          .resumeThread({
            threadId,
            providerThread: otherThread,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(authExit));
        assert.equal(session.canResumeAfterRestart, true);

        // 2. session/resume -32601 marks resume rejected.
        resumeErrorMethod = "session/resume";
        const resumeExit = yield* session
          .resumeThread({
            threadId,
            providerThread: otherThread,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(resumeExit));
        assert.equal(session.canResumeAfterRestart, false);

        // 3. Subsequent successful readThreadSnapshot (session/load) clears only load, preserving resume rejection.
        yield* session.readThreadSnapshot!({ providerThread: otherThread });
        assert.equal(session.canResumeAfterRestart, false);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "observes downgraded post-teardown init via restartAcpRuntime onInitialized and fails closed on Stop closeSession when unsupported",
    () =>
      Effect.gen(function* () {
        const v1WithClose = makeInit({
          name: "agy",
          version: "2.0.0",
          protocolVersion: 2,
          loadSession: true,
          resume: true,
          close: true,
        });
        const downgradedNoResumeNoClose = makeInit({
          name: "agy",
          version: "1.4.0",
          protocolVersion: 1,
          loadSession: false,
          resume: false,
          close: false,
        });
        let spawns = 0;
        let closeCallsOnSecondRuntime = 0;
        const promptStarted = yield* Queue.unbounded<void>();

        const scope = yield* Scope.make();
        const adapter = yield* makeAcpAdapter({
          instanceId: INSTANCE_ID,
          selfInvocation: yield* resolveSelfInvocation(),
          continuationRequests: { offer: () => Effect.void },
          flavor: {
            driver: DRIVER,
            resumeMethod: "resume",
            followAgentWorkState: true,
            capabilities: AcpProviderCapabilities,
            makeRuntime: (runtimeInput) =>
              Effect.sync(() => {
                spawns += 1;
                const currentSpawn = spawns;
                return makeFakeAcpRuntime({
                  sessionId: `sess-stop-${currentSpawn}`,
                  initializeResult: currentSpawn === 1 ? v1WithClose : downgradedNoResumeNoClose,
                  onInitialized: runtimeInput.onInitialized,
                  onPrompt: () =>
                    Queue.offer(promptStarted, undefined).pipe(Effect.andThen(Effect.never)),
                  ...(currentSpawn === 2
                    ? {
                        onCloseSession: () =>
                          Effect.sync(() => {
                            closeCallsOnSecondRuntime += 1;
                          }).pipe(
                            Effect.andThen(
                              Effect.fail(
                                new EffectAcpErrors.AcpTransportError({
                                  detail: "ACP session runtime has not been started",
                                  cause: "ACP session runtime has not been started",
                                }),
                              ),
                            ),
                          ),
                      }
                    : {}),
                });
              }),
          },
        });

        const threadId = ThreadId.make("thread-post-teardown-downgrade");
        const session = yield* adapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("ps-post-teardown-downgrade"),
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          })
          .pipe(Effect.provideService(Scope.Scope, scope));
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });
        assert.equal(session.canResumeAfterRestart, true);

        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            now,
            ordinal: 1,
            text: "start long prompt",
          }),
        );
        yield* Queue.take(promptStarted);
        const turnEvent = yield* session.events.pipe(
          Stream.filter(
            (
              event,
            ): event is Extract<
              ProviderAdapter.ProviderAdapterEvent,
              { readonly type: "provider_turn.updated" }
            > => event.type === "provider_turn.updated",
          ),
          Stream.runHead,
        );
        if (turnEvent._tag !== "Some") {
          assert.fail("expected provider_turn.updated event");
        }
        const activeProviderTurnId = turnEvent.value.providerTurn.id;

        // Stop succeeds on v1WithClose (started + close capability), marking runtimeRestartRequired.
        yield* session.interruptTurn({
          providerThread,
          providerTurnId: activeProviderTurnId,
          requestRuntimeRestart: true,
        });

        // Next resumeThread triggers restartRuntimeAfterTeardownIfRequired -> restartAcpRuntime (with onInitialized)
        // -> clears activeSessionSetup to null -> initialize() observes downgraded binary -> fails activateSession.
        const restartExit = yield* session
          .resumeThread({
            threadId,
            providerThread,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(restartExit));
        assert.equal(spawns, 2);
        // Downgraded init observed via restartAcpRuntime onInitialized flipped canResumeAfterRestart to false.
        assert.equal(session.canResumeAfterRestart, false);

        // Closing scope delegates to runtime.closeSession() which fails closed (ignored by finalizer).
        yield* Scope.close(scope, Exit.void);
        assert.equal(closeCallsOnSecondRuntime, 1);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect("fails closed on Stop confirmation when runtime.closeSession rejects with -32601", () =>
    Effect.gen(function* () {
      const initNoClose = makeInit({
        name: "agy",
        version: "2.0.0",
        protocolVersion: 2,
        loadSession: true,
        resume: true,
        close: false,
      });
      const promptStarted = yield* Queue.unbounded<void>();

      const adapter = yield* makeAcpAdapter({
        instanceId: INSTANCE_ID,
        selfInvocation: yield* resolveSelfInvocation(),
        continuationRequests: { offer: () => Effect.void },
        flavor: {
          driver: DRIVER,
          resumeMethod: "resume",
          followAgentWorkState: true,
          capabilities: AcpProviderCapabilities,
          makeRuntime: (runtimeInput) =>
            Effect.sync(() =>
              makeFakeAcpRuntime({
                sessionId: "sess-no-close",
                initializeResult: initNoClose,
                onInitialized: runtimeInput.onInitialized,
                onPrompt: () =>
                  Queue.offer(promptStarted, undefined).pipe(Effect.andThen(Effect.never)),
              }),
            ),
        },
      });

      const threadId = ThreadId.make("thread-stop-no-close");
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("ps-stop-no-close"),
        modelSelection: MODEL_SELECTION,
        runtimePolicy: RUNTIME_POLICY,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection: MODEL_SELECTION,
        runtimePolicy: RUNTIME_POLICY,
      });

      const now = yield* DateTime.now;
      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          now,
          ordinal: 1,
          text: "run forever",
        }),
      );
      yield* Queue.take(promptStarted);
      const turnEvent = yield* session.events.pipe(
        Stream.filter(
          (
            event,
          ): event is Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_turn.updated" }
          > => event.type === "provider_turn.updated",
        ),
        Stream.runHead,
      );
      if (turnEvent._tag !== "Some") {
        assert.fail("expected provider_turn.updated event");
      }
      const activeProviderTurnId = turnEvent.value.providerTurn.id;

      const interruptExit = yield* session
        .interruptTurn({
          providerThread,
          providerTurnId: activeProviderTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(interruptExit));
      if (Exit.isFailure(interruptExit)) {
        const err = Cause.squash(
          interruptExit.cause,
        ) as ProviderAdapter.ProviderAdapterInterruptError;
        assert.equal(err._tag, "ProviderAdapterInterruptError");
      }
    }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "preserves canResumeAfterRestart when an uncommitted startReplacementAcpRuntime candidate aborts",
    () =>
      Effect.gen(function* () {
        const resumableInit = makeInit({
          name: "agy",
          version: "2.0.0",
          loadSession: true,
          resume: true,
        });
        const downgradedCandidateInit = makeInit({
          name: "agy",
          version: "1.0.0",
          loadSession: false,
          resume: false,
        });
        let spawns = 0;

        const adapter = yield* makeAcpAdapter({
          instanceId: INSTANCE_ID,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: DRIVER,
            resumeMethod: "resume",
            capabilities: AcpProviderCapabilities,
            makeRuntime: (runtimeInput) =>
              Effect.sync(() => {
                spawns += 1;
                const isCandidate = spawns === 2;
                return makeFakeAcpRuntime({
                  sessionId: isCandidate ? "candidate-sess" : "live-sess",
                  initializeResult: isCandidate ? downgradedCandidateInit : resumableInit,
                  onInitialized: runtimeInput.onInitialized,
                  ...(isCandidate
                    ? {
                        onStart: () =>
                          Effect.fail(
                            new EffectAcpErrors.AcpTransportError({
                              detail: "candidate failed before commit",
                              cause: "candidate failed before commit",
                            }),
                          ),
                      }
                    : {}),
                });
              }),
          },
        });

        const threadId = ThreadId.make("thread-candidate-abort");
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("ps-candidate-abort"),
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });
        const existingThread = yield* session.ensureThread({
          threadId,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });
        assert.equal(session.canResumeAfterRestart, true);

        const candidateExit = yield* session
          .ensureThread({
            threadId: ThreadId.make("thread-candidate-abort-2"),
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
            existingProviderThread: existingThread,
            forceNewNativeThread: true,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(candidateExit));
        assert.equal(spawns, 2);
        assert.equal(session.canResumeAfterRestart, true);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );
});
