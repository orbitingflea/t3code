// oxlint-disable effecttsgo/node-builtin-import -- integration tests spawn mock ACP child scripts and temp files.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSessionId, type ProviderTurnId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapter.testkit.ts";
import { makeAntigravityAdapter } from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  ANTIGRAVITY_CLI_TOKEN_FILE,
  isAntigravityAccountChanged,
  readAntigravityCliAccount,
} from "../antigravityCliRuntime/antigravityCliRuntime.ts";

const INSTANCE_ID = ProviderInstanceId.make("antigravity-rollover-test");
const MODEL_SELECTION: ModelSelection = {
  instanceId: INSTANCE_ID,
  model: "gemini-2.5-pro",
};
const RUNTIME_POLICY: ProviderAdapter.ProviderAdapterRuntimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
};

const layerAdapterDeps = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

const MOCK_ROLLOVER_ACP_SCRIPT = `
const fs = require("node:fs");
const readline = require("node:readline");

const childId = process.env.MOCK_CHILD_ID || "1";
const scenario = process.env.MOCK_SCENARIO || "happy";
const markerPath = process.env.MOCK_MARKER;
const triggerPath = process.env.MOCK_TRIGGER;
const eofDelayMs = Number(process.env.MOCK_EOF_DELAY_MS || "60");
const sessionId = "sess-rollover-1";

const log = (line) => {
  if (markerPath) fs.appendFileSync(markerPath, "child" + childId + ":" + line + "\\n", "utf8");
};
log("spawn");

process.on("SIGTERM", () => {
  log("sigterm");
  process.exit(143);
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

let activePromptId = null;
let promptCount = 0;
let triggerTimer = null;

const stopTrigger = () => {
  if (triggerTimer) {
    clearInterval(triggerTimer);
    triggerTimer = null;
  }
};

const emitChunk = (text) => {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
};

const configOptions = [
  {
    type: "select",
    id: "model",
    name: "Model",
    category: "model",
    currentValue: "gemini-3-flash",
    options: [
      { value: "gemini-3-flash", name: "Gemini 3 Flash" },
      { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
    ],
  },
];

rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "agy", version: "1.5.24" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      },
    });
  } else if (req.method === "authenticate") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/new") {
    log("session/new");
    send({ jsonrpc: "2.0", id: req.id, result: { sessionId, configOptions } });
  } else if (req.method === "session/resume") {
    log("session/resume:" + req.params.sessionId);
    send({ jsonrpc: "2.0", id: req.id, result: { configOptions } });
  } else if (req.method === "session/set_config_option") {
    log("set_config:" + req.params.value);
    send({ jsonrpc: "2.0", id: req.id, result: { configOptions } });
  } else if (req.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  } else if (req.method === "session/prompt") {
    promptCount += 1;
    const text = (req.params.prompt || [])
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("");
    log("prompt:" + JSON.stringify(text));
    if (childId === "1") {
      activePromptId = req.id;
      if (scenario === "happy" || scenario === "stop-during-eof") {
        emitChunk("Part 1. ");
      } else if (scenario === "tool-and-subagent") {
        emitChunk("Working. ");
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "fg-tool-1",
              title: "Edit file",
              kind: "edit",
              status: "in_progress",
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "sub-call-1",
              title: "Running invoke_subagent",
              kind: "other",
              status: "in_progress",
              rawInput: { Role: "Researcher", Prompt: "Check files", TypeName: "research" },
            },
          },
        });
        triggerTimer = setInterval(() => {
          if (triggerPath && fs.existsSync(triggerPath)) {
            stopTrigger();
            log("fg-tool-completed");
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "fg-tool-1",
                  status: "completed",
                },
              },
            });
          }
        }, 40);
      } else if (scenario === "steer") {
        if (promptCount === 1) {
          emitChunk("Initial. ");
        } else {
          // Hold steer acknowledgment until trigger file appears.
          triggerTimer = setInterval(() => {
            if (triggerPath && fs.existsSync(triggerPath)) {
              stopTrigger();
              log("steer-ack");
              emitChunk("Steer acknowledged. ");
            }
          }, 40);
        }
      }
    } else {
      emitChunk("Part 2.");
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          stopReason: "end_turn",
          usage: { totalTokens: 250, inputTokens: 150, outputTokens: 100 },
        },
      });
    }
  } else if (req.method === "session/cancel") {
    log("cancel");
    stopTrigger();
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({
        jsonrpc: "2.0",
        id,
        result: {
          stopReason: "cancelled",
          usage: { totalTokens: 100, inputTokens: 60, outputTokens: 40 },
        },
      });
    }
  }
});

rl.on("close", () => {
  stopTrigger();
  log("stdin-eof");
  process.stdout.end();
  setTimeout(() => {
    log("clean-exit");
    process.exit(0);
  }, eofDelayMs);
});
`;

const writeToken = (tokenPath: string, refreshToken: string, email: string) => {
  NodeFS.writeFileSync(
    tokenPath,
    JSON.stringify({ refresh_token: refreshToken, id_token_email: email }),
    "utf8",
  );
};

const readMarkers = (markerPath: string): ReadonlyArray<string> =>
  NodeFS.existsSync(markerPath)
    ? NodeFS.readFileSync(markerPath, "utf8").trim().split("\n").filter(Boolean)
    : [];

function setupRolloverFixture(options: {
  readonly scenario: "happy" | "tool-and-subagent" | "stop-during-eof" | "steer";
  readonly eofDelayMs?: number;
}) {
  return Effect.gen(function* () {
    const tempDir = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `agy-rollover-${options.scenario}-`)),
    );
    const scriptPath = NodePath.join(tempDir, "mock-acp.cjs");
    const markerPath = NodePath.join(tempDir, "marker.log");
    const triggerPath = NodePath.join(tempDir, "trigger");
    const tokenPath = NodePath.join(tempDir, ANTIGRAVITY_CLI_TOKEN_FILE);
    NodeFS.writeFileSync(scriptPath, MOCK_ROLLOVER_ACP_SCRIPT, "utf8");
    writeToken(tokenPath, "refresh-account-a", "a@example.com");

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const fileSystem = yield* FileSystem.FileSystem;
    const selfInvocation = yield* resolveSelfInvocation();
    const turnIdReady = yield* Deferred.make<ProviderTurnId>();
    const firstAssistantChunk = yield* Deferred.make<void>();
    const subagentStarted = yield* Deferred.make<void>();
    const turnTerminal = yield* Deferred.make<void>();
    const child1GracefulShutdownStarted = yield* Deferred.make<void>();
    const polledChangedTwice = yield* Deferred.make<void>();
    let spawnCount = 0;
    let changedPollCount = 0;

    const adapter = yield* makeAntigravityAdapter({
      instanceId: INSTANCE_ID,
      profileDirectory: tempDir,
      selfInvocation,
      withProcess: (_close, effect) => effect,
      defaultModel: Effect.succeed("gemini-2.5-pro"),
      makeRuntime: (input) =>
        Effect.gen(function* () {
          spawnCount += 1;
          const childId = String(spawnCount);
          const baseline = yield* readAntigravityCliAccount(tokenPath, { digest, fileSystem });
          const runtime = yield* makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner: spawner,
            spawn: {
              command: process.execPath,
              args: [scriptPath],
              env: {
                ...process.env,
                MOCK_CHILD_ID: childId,
                MOCK_SCENARIO: options.scenario,
                MOCK_MARKER: markerPath,
                MOCK_TRIGGER: triggerPath,
                MOCK_EOF_DELAY_MS: String(options.eofDelayMs ?? 60),
              },
            },
            gracefulStdinEofExitTimeout: "2 seconds",
          }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto));
          return {
            ...runtime,
            accountChanged: readAntigravityCliAccount(tokenPath, { digest, fileSystem }).pipe(
              Effect.map((current) => {
                const changed = isAntigravityAccountChanged(baseline, current);
                if (changed && childId === "1") {
                  changedPollCount += 1;
                  if (changedPollCount >= 2) {
                    Deferred.doneUnsafe(polledChangedTwice, Exit.void);
                  }
                }
                return changed;
              }),
            ),
            ...(runtime.gracefulShutdown === undefined
              ? {}
              : {
                  gracefulShutdown: Effect.sync(() => {
                    if (childId === "1") {
                      Deferred.doneUnsafe(child1GracefulShutdownStarted, Exit.void);
                    }
                  }).pipe(Effect.andThen(runtime.gracefulShutdown)),
                }),
          };
        }),
    });

    const sessionScope = yield* Scope.make();
    const threadId = ThreadId.make(`thread-rollover-${options.scenario}`);
    const providerSessionId = ProviderSessionId.make(`ps-rollover-${options.scenario}`);
    const session = yield* adapter
      .openSession({
        threadId,
        providerSessionId,
        modelSelection: MODEL_SELECTION,
        runtimePolicy: RUNTIME_POLICY,
      })
      .pipe(Effect.provideService(Scope.Scope, sessionScope));

    const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
    const collector = yield* Stream.runForEach(session.events, (event) =>
      Effect.sync(() => {
        events.push(event);
        if (event.type === "provider_turn.updated") {
          Deferred.doneUnsafe(turnIdReady, Exit.succeed(event.providerTurn.id));
        } else if (event.type === "message.updated" && event.message.role === "assistant") {
          Deferred.doneUnsafe(firstAssistantChunk, Exit.void);
        } else if (event.type === "subagent.updated") {
          Deferred.doneUnsafe(subagentStarted, Exit.void);
        } else if (event.type === "turn.terminal") {
          Deferred.doneUnsafe(turnTerminal, Exit.void);
        }
      }),
    ).pipe(Effect.forkChild);

    const providerThread = yield* session.ensureThread({
      threadId,
      modelSelection: MODEL_SELECTION,
      runtimePolicy: RUNTIME_POLICY,
      providerSessionId,
    });

    const cleanup = Effect.gen(function* () {
      yield* Scope.close(sessionScope, Exit.void);
      yield* Fiber.interrupt(collector);
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    });

    return {
      tempDir,
      markerPath,
      triggerPath,
      tokenPath,
      threadId,
      session,
      providerThread,
      events,
      turnIdReady,
      firstAssistantChunk,
      subagentStarted,
      turnTerminal,
      child1GracefulShutdownStarted,
      polledChangedTwice,
      getSpawnCount: () => spawnCount,
      cleanup,
    };
  });
}

describe("Antigravity mid-turn account-switch rollover (real process)", () => {
  it.live(
    "rolls over seamlessly mid-turn with zero overlap, single terminal event, and resumed model",
    () =>
      Effect.gen(function* () {
        const fx = yield* setupRolloverFixture({ scenario: "happy" });
        try {
          const turnInput = makeTurnInput({
            threadId: fx.threadId,
            providerThread: fx.providerThread,
            instanceId: INSTANCE_ID,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
            now: yield* DateTime.now,
            messageText: "Do long work",
          });
          yield* fx.session.startTurn(turnInput);
          const providerTurnId = yield* Deferred.await(fx.turnIdReady);
          yield* Deferred.await(fx.firstAssistantChunk);

          // Switch active CLI account on disk mid-turn.
          writeToken(fx.tokenPath, "refresh-account-b", "b@example.com");

          yield* Deferred.await(fx.turnTerminal);

          const markers = readMarkers(fx.markerPath);
          assert.strictEqual(fx.getSpawnCount(), 2);
          assert.notInclude(markers, "child1:sigterm");

          const idxCancel = markers.indexOf("child1:cancel");
          const idxEof = markers.indexOf("child1:stdin-eof");
          const idxCleanExit = markers.indexOf("child1:clean-exit");
          const idxChild2Spawn = markers.indexOf("child2:spawn");
          const idxResume = markers.indexOf("child2:session/resume:sess-rollover-1");
          const idxModel = markers.indexOf("child2:set_config:gemini-2.5-pro");
          const idxContPrompt = markers.indexOf(
            `child2:prompt:${JSON.stringify("Continue where you left off.")}`,
          );

          assert.isAbove(idxCancel, -1);
          assert.isAbove(idxEof, idxCancel);
          assert.isAbove(idxCleanExit, idxEof);
          // Invariant I2: old child exits cleanly BEFORE new child spawns.
          assert.isAbove(idxChild2Spawn, idxCleanExit);
          assert.isAbove(idxResume, idxChild2Spawn);
          assert.isAbove(idxModel, idxResume);
          assert.isAbove(idxContPrompt, idxModel);

          // Invariant I1: single completed terminal event on the same providerTurnId.
          const terminals = fx.events.filter((e) => e.type === "turn.terminal");
          assert.strictEqual(terminals.length, 1);
          assert.strictEqual(terminals[0]?.providerTurnId, providerTurnId);
          assert.strictEqual(terminals[0]?.status, "completed");

          const messages = fx.events.filter((e) => e.type === "message.updated");
          assert.isFalse(messages.some((e) => e.message.role === "user"));
          const assistantTexts = messages
            .filter((e) => e.message.role === "assistant")
            .map((e) => e.message.text)
            .join(" ");
          assert.include(assistantTexts, "Part 1.");
          assert.include(assistantTexts, "Part 2.");
        } finally {
          yield* fx.cleanup;
        }
      }).pipe(Effect.provide(layerAdapterDeps)),
  );

  it.live("waits for foreground tool to finish but does not wait for native subagent (I4)", () =>
    Effect.gen(function* () {
      const fx = yield* setupRolloverFixture({ scenario: "tool-and-subagent" });
      try {
        const turnInput = makeTurnInput({
          threadId: fx.threadId,
          providerThread: fx.providerThread,
          instanceId: INSTANCE_ID,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
          now: yield* DateTime.now,
          messageText: "Run tool and subagent",
        });
        yield* fx.session.startTurn(turnInput);
        yield* Deferred.await(fx.subagentStarted);

        // Switch account while both foreground tool and native subagent are in progress.
        writeToken(fx.tokenPath, "refresh-account-b", "b@example.com");
        // Watcher detects account change (5s) and re-checks at 1s safe-point poll: still blocked.
        yield* Deferred.await(fx.polledChangedTwice);
        assert.strictEqual(fx.getSpawnCount(), 1);
        assert.notInclude(readMarkers(fx.markerPath), "child1:cancel");

        // Finish only the foreground tool; native subagent remains running.
        NodeFS.writeFileSync(fx.triggerPath, "go", "utf8");

        yield* Deferred.await(fx.turnTerminal);

        const markers = readMarkers(fx.markerPath);
        const contLine = markers.find((m) => m.startsWith("child2:prompt:"));
        assert.isDefined(contLine);
        assert.include(contLine!, "Continue where you left off.");
        assert.include(contLine!, "Active subagents were stopped during the process restart");
        assert.include(contLine!, "sub-call-1");

        const cancelledSubagents = fx.events.filter(
          (e) => e.type === "subagent.updated" && e.subagent.status === "cancelled",
        );
        assert.isAtLeast(cancelledSubagents.length, 1);

        const terminals = fx.events.filter((e) => e.type === "turn.terminal");
        assert.strictEqual(terminals.length, 1);
        assert.strictEqual(terminals[0]?.status, "completed");
      } finally {
        yield* fx.cleanup;
      }
    }).pipe(Effect.provide(layerAdapterDeps)),
  );

  it.live(
    "Stop aborts immediately during slow gracefulShutdown without spawning child 2 (I3)",
    () =>
      Effect.gen(function* () {
        const fx = yield* setupRolloverFixture({
          scenario: "stop-during-eof",
          eofDelayMs: 4_000,
        });
        try {
          const turnInput = makeTurnInput({
            threadId: fx.threadId,
            providerThread: fx.providerThread,
            instanceId: INSTANCE_ID,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
            now: yield* DateTime.now,
            messageText: "Long work to stop",
          });
          yield* fx.session.startTurn(turnInput);
          const providerTurnId = yield* Deferred.await(fx.turnIdReady);
          yield* Deferred.await(fx.firstAssistantChunk);

          writeToken(fx.tokenPath, "refresh-account-b", "b@example.com");
          yield* Deferred.await(fx.child1GracefulShutdownStarted);

          const startedAt = yield* Clock.currentTimeMillis;
          yield* fx.session.interruptTurn({
            providerThread: fx.providerThread,
            providerTurnId,
          });
          const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;

          assert.isBelow(elapsedMs, 2_000);
          assert.strictEqual(fx.getSpawnCount(), 1);
          const terminals = fx.events.filter((e) => e.type === "turn.terminal");
          assert.strictEqual(terminals.length, 1);
          assert.strictEqual(terminals[0]?.providerTurnId, providerTurnId);
          assert.strictEqual(terminals[0]?.status, "interrupted");
        } finally {
          yield* fx.cleanup;
        }
      }).pipe(Effect.provide(layerAdapterDeps)),
  );

  it.live("delays rollover while a mid-turn steer is unacknowledged, then rolls over cleanly", () =>
    Effect.gen(function* () {
      const fx = yield* setupRolloverFixture({ scenario: "steer" });
      try {
        const turnInput = makeTurnInput({
          threadId: fx.threadId,
          providerThread: fx.providerThread,
          instanceId: INSTANCE_ID,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
          now: yield* DateTime.now,
          messageText: "Start task",
        });
        yield* fx.session.startTurn(turnInput);
        const providerTurnId = yield* Deferred.await(fx.turnIdReady);
        yield* Deferred.await(fx.firstAssistantChunk);

        // Steer mid-turn and switch account while steer is still unacknowledged.
        yield* fx.session.steerTurn({
          threadId: fx.threadId,
          runId: turnInput.runId,
          providerThread: fx.providerThread,
          providerTurnId,
          message: {
            ...turnInput.message,
            text: "Steer instruction",
          },
        });
        writeToken(fx.tokenPath, "refresh-account-b", "b@example.com");

        // Watcher detects account change (5s) and re-checks at 1s safe-point poll: still blocked.
        yield* Deferred.await(fx.polledChangedTwice);
        assert.strictEqual(fx.getSpawnCount(), 1);

        // Allow child 1 to emit progress acknowledging the steer.
        NodeFS.writeFileSync(fx.triggerPath, "go", "utf8");

        yield* Deferred.await(fx.turnTerminal);

        assert.strictEqual(fx.getSpawnCount(), 2);
        const terminals = fx.events.filter((e) => e.type === "turn.terminal");
        assert.strictEqual(terminals.length, 1);
        assert.strictEqual(terminals[0]?.status, "completed");
        const markers = readMarkers(fx.markerPath);
        assert.include(markers, "child1:steer-ack");
        assert.include(markers, `child2:prompt:${JSON.stringify("Continue where you left off.")}`);
      } finally {
        yield* fx.cleanup;
      }
    }).pipe(Effect.provide(layerAdapterDeps)),
  );
});
