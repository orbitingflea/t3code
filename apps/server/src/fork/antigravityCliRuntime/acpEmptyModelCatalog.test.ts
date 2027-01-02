import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { type AcpAdapterFlavor, makeAcpAdapter } from "@t3tools/provider-acp/server/adapter";
import {
  type FakeAcpRuntimeAttachment,
  type FakeAcpRuntimeController,
  defaultAcpInitializeResult,
  makeFakeAcpRuntime,
} from "@t3tools/provider-acp/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeTurnInput } from "../../orchestration-v2/Adapters/AcpAdapter.testkit.ts";
import { makeAntigravityAcpAdapterFlavor } from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";
import { AntigravityProviderCapabilities } from "../../provider/acp/AntigravityConfig.ts";

const withoutProfileHooks = ({
  onTurnRuntimeReady: _onTurnRuntimeReady,
  watchPromptOutcome: _watchPromptOutcome,
  readPromptHistoryEpoch: _readPromptHistoryEpoch,
  subagentsOutlivingPrompt: _subagentsOutlivingPrompt,
  outlivingSubagentsAtWork: _outlivingSubagentsAtWork,
  toolMayChangeOutlivingSubagents: _toolMayChangeOutlivingSubagents,
  readSubagentTranscript: _readSubagentTranscript,
  makeSubagentTranscriptBatch: _makeSubagentTranscriptBatch,
  hasPendingReply: _hasPendingReply,
  backgroundTaskToolCallId: _backgroundTaskToolCallId,
  readPromptBackgroundActivity: _readPromptBackgroundActivity,
  executedModel: _executedModel,
  foregroundIdleEarlyRelease: _foregroundIdleEarlyRelease,
  ...profileless
}: AcpAdapterFlavor): AcpAdapterFlavor => profileless;

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

const selectModelOption = (
  currentValue: string,
  options: ReadonlyArray<{ readonly value: string; readonly name: string }>,
  category: "model" | null = "model",
): EffectAcpSchema.SessionConfigOption => ({
  id: "model",
  name: "Model",
  ...(category === null ? {} : { category }),
  type: "select",
  currentValue,
  options: [...options],
});

const resumeInitResult = defaultAcpInitializeResult({
  agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
});

interface FakeRuntimeSpec {
  readonly index: number;
  readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly models?: EffectAcpSchema.SessionModelState;
  readonly rejectModel?: (value: string) => boolean;
  readonly onSetConfigOption?: (
    id: string,
    value: string | boolean,
  ) => ReadonlyArray<EffectAcpSchema.SessionConfigOption> | undefined;
  readonly onResume?: (index: number) => void;
  readonly onPrompt?: (index: number) => void;
  readonly onCreated?: (controller: FakeAcpRuntimeController) => void;
  readonly onClose: () => void;
}

const makeTrackedFakeRuntime = (input: FakeAcpRuntimeAttachment, spec: FakeRuntimeSpec) =>
  Effect.gen(function* () {
    yield* Scope.addFinalizer(yield* Effect.scope, Effect.sync(spec.onClose));
    let currentConfigOptions = spec.configOptions;
    const useCustomSetConfigOption =
      spec.rejectModel !== undefined || spec.onSetConfigOption !== undefined;
    const fake = yield* makeFakeAcpRuntime({
      sessionId: `bootstrap-${spec.index}`,
      initializeResult: resumeInitResult,
      configOptions: spec.configOptions,
      ...(spec.models === undefined ? {} : { models: spec.models }),
      onResumeSession: (targetSessionId) =>
        Effect.sync(() => {
          spec.onResume?.(spec.index);
          return {
            sessionId: targetSessionId,
            initializeResult: resumeInitResult,
            sessionSetupResult: {
              sessionId: targetSessionId,
              configOptions: currentConfigOptions,
              ...(spec.models === undefined ? {} : { models: spec.models }),
            },
            modelConfigId: currentConfigOptions.find((option) => option.id === "model")?.id,
          };
        }),
      ...(useCustomSetConfigOption
        ? {
            onSetConfigOption: (id, value) => {
              if (
                id === "model" &&
                typeof value === "string" &&
                spec.rejectModel?.(value) === true
              ) {
                return Effect.fail(
                  EffectAcpErrors.AcpRequestError.invalidParams(`Unknown model ID: ${value}`),
                );
              }
              const updated = spec.onSetConfigOption?.(id, value);
              if (updated !== undefined) {
                currentConfigOptions = updated;
              }
              return Effect.succeed({ configOptions: currentConfigOptions });
            },
          }
        : {}),
      onPrompt: () =>
        Effect.sync(() => {
          spec.onPrompt?.(spec.index);
          return { stopReason: "end_turn" as const };
        }),
    });
    spec.onCreated?.(fake.controller);
    return fake.attach(input);
  });

const openAcpFixture = (input: {
  readonly label: string;
  readonly kind?: "antigravity" | "generic";
  readonly initialModel?: string;
  readonly initialOptions?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  readonly customModels?: ReadonlyArray<string>;
  readonly resumedSessionId?: string;
  readonly makeRuntime: (
    input: FakeAcpRuntimeAttachment,
  ) => Effect.Effect<AcpSessionRuntime.AcpSessionRuntime["Service"], never, Scope.Scope>;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const random = yield* SecureRandom.SecureRandom;
    const tmp = yield* fs.makeTempDirectoryScoped({ prefix: `t3-${input.label}-` });
    const instanceId = ProviderInstanceId.make(input.label);
    const threadId = ThreadId.make(`thread:${input.label}`);
    const initialModel = input.initialModel ?? ANTIGRAVITY_DEFAULT_MODEL;
    const selfInvocation = yield* resolveSelfInvocation();
    const flavor: AcpAdapterFlavor =
      input.kind === "generic"
        ? {
            driver: ProviderDriverKind.make("acpRegistry"),
            runtimeHarness: "ACP",
            capabilities: AntigravityProviderCapabilities,
            resumeMethod: "resume",
            preferResumeSession: true,
            ...(input.customModels === undefined ? {} : { customModels: input.customModels }),
            makeRuntime: input.makeRuntime,
          }
        : withoutProfileHooks(
            makeAntigravityAcpAdapterFlavor({
              instanceId,
              profileDirectory: tmp,
              selfInvocation,
              makeRuntime: input.makeRuntime,
              withProcess: (_stop, task) => task,
              defaultModel: Effect.undefined,
              random,
              fileSystem: fs,
              path,
              host,
            }),
          );
    const adapter = yield* makeAcpAdapter({ instanceId, selfInvocation, flavor });
    const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmp,
    });
    const initialSelection = {
      instanceId,
      model: initialModel,
      ...(input.initialOptions === undefined ? {} : { options: input.initialOptions }),
    };
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-${input.label}`),
      modelSelection: initialSelection,
      runtimePolicy,
    });
    const existingThread = yield* session.ensureThread({
      threadId,
      modelSelection: initialSelection,
      runtimePolicy,
    });
    const providerThread =
      input.resumedSessionId === undefined
        ? existingThread
        : {
            ...existingThread,
            nativeThreadRef: {
              ...existingThread.nativeThreadRef!,
              nativeId: input.resumedSessionId,
            },
          };
    const terminalQueue = yield* Queue.unbounded<void>();
    const selectionUpdates: Array<{
      readonly from: string;
      readonly to: string;
    }> = [];
    const collector = yield* session.events.pipe(
      Stream.runForEach((event) => {
        if (event.type === "thread_model_selection.updated" && event.modelChange !== undefined) {
          selectionUpdates.push(event.modelChange);
          return Effect.void;
        }
        return event.type === "turn.terminal" ? Queue.offer(terminalQueue, undefined) : Effect.void;
      }),
      Effect.forkScoped({ startImmediately: true }),
    );
    const now = yield* DateTime.now;
    const turnInput = (
      ordinal: number,
      messageText: string,
      model: string,
      options?: ReadonlyArray<{ readonly id: string; readonly value: string }>,
    ) =>
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        now,
        ordinal,
        messageText,
        modelSelection: {
          instanceId,
          model,
          ...(options === undefined ? {} : { options }),
        },
        runtimePolicy,
      });
    return {
      instanceId,
      threadId,
      runtimePolicy,
      session,
      providerThread,
      terminalQueue,
      selectionUpdates,
      collector,
      turnInput,
    };
  });

describe("ACP empty model catalog startup handling", () => {
  it.effect(
    "tears down and restarts an Antigravity runtime that started without an available model list on startTurn",
    () =>
      Effect.gen(function* () {
        const onlineOptions = [
          selectModelOption("gemini-4-neon", [{ value: "gemini-4-neon", name: "Gemini Neon" }]),
        ];
        let runtimeCount = 0;
        let closedRuntimes = 0;
        const resumedByRuntime: Array<number> = [];
        const promptedByRuntime: Array<number> = [];

        const fixture = yield* openAcpFixture({
          label: "ag-empty-catalog",
          resumedSessionId: "session-empty-catalog",
          makeRuntime: (input) => {
            const index = ++runtimeCount;
            const online = index >= 2;
            return makeTrackedFakeRuntime(input, {
              index,
              configOptions: online ? onlineOptions : [],
              rejectModel: () => !online,
              onResume: (i) => resumedByRuntime.push(i),
              onPrompt: (i) => promptedByRuntime.push(i),
              onClose: () => {
                closedRuntimes += 1;
              },
            });
          },
        });

        const firstAttempt = yield* fixture.session
          .startTurn(fixture.turnInput(1, "Attempt during outage", "gemini-4-neon"))
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(firstAttempt));
        if (Exit.isFailure(firstAttempt)) {
          const failureError = Cause.squash(
            firstAttempt.cause,
          ) as ProviderAdapter.ProviderAdapterTurnStartError;
          assert.equal(failureError.refusedBeforePrompt, true);
          assert.equal(
            makeProviderFailure({ cause: firstAttempt.cause }).message,
            'The agent started without an available model list, so it could not select "gemini-4-neon". Check the provider connection and retry.',
          );
        }
        assert.equal(runtimeCount, 1);
        assert.equal(closedRuntimes, 1);
        assert.deepEqual(resumedByRuntime, [1]);
        assert.deepEqual(promptedByRuntime, []);

        yield* fixture.session.startTurn(
          fixture.turnInput(2, "Retry after recovery", "gemini-4-neon"),
        );
        yield* Queue.take(fixture.terminalQueue);
        yield* Fiber.interrupt(fixture.collector);
        assert.equal(runtimeCount, 2);
        assert.deepEqual(resumedByRuntime, [1, 2]);
        assert.deepEqual(promptedByRuntime, [2]);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "tears down and restarts an Antigravity runtime when resumeThread sees an empty model list",
    () =>
      Effect.gen(function* () {
        const sessionId = "session-resume-empty";
        const onlineOptions = [
          selectModelOption("gemini-4-neon", [{ value: "gemini-4-neon", name: "Gemini Neon" }]),
        ];
        let runtimeCount = 0;
        let closedRuntimes = 0;

        const fixture = yield* openAcpFixture({
          label: "ag-resume-empty",
          resumedSessionId: sessionId,
          makeRuntime: (input) => {
            const index = ++runtimeCount;
            const online = index >= 2;
            return makeTrackedFakeRuntime(input, {
              index,
              configOptions: online ? onlineOptions : [],
              rejectModel: () => !online,
              onClose: () => {
                closedRuntimes += 1;
              },
            });
          },
        });
        const modelSelection = { instanceId: fixture.instanceId, model: "gemini-4-neon" };

        const firstResume = yield* fixture.session
          .resumeThread({
            threadId: fixture.threadId,
            providerThread: fixture.providerThread,
            modelSelection,
            runtimePolicy: fixture.runtimePolicy,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(firstResume));
        if (Exit.isFailure(firstResume)) {
          assert.equal(
            makeProviderFailure({ cause: firstResume.cause }).message,
            'The agent started without an available model list, so it could not select "gemini-4-neon". Check the provider connection and retry.',
          );
        }
        assert.equal(runtimeCount, 1);
        assert.equal(closedRuntimes, 1);

        const secondResume = yield* fixture.session.resumeThread({
          threadId: fixture.threadId,
          providerThread: fixture.providerThread,
          modelSelection,
          runtimePolicy: fixture.runtimePolicy,
        });
        yield* Fiber.interrupt(fixture.collector);
        assert.equal(secondResume.nativeThreadRef?.nativeId, sessionId);
        assert.equal(runtimeCount, 2);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "keeps a healthy Antigravity runtime alive when its model option omits category and rejects an unlisted model",
    () =>
      Effect.gen(function* () {
        const configOptions = [
          selectModelOption(
            "gemini-helium",
            [{ value: "gemini-helium", name: "Gemini Helium" }],
            null,
          ),
        ];
        assert.isFalse("category" in configOptions[0]!);
        let runtimeCount = 0;
        let closedRuntimes = 0;

        const fixture = yield* openAcpFixture({
          label: "ag-refused-model",
          initialModel: "gemini-helium",
          makeRuntime: (input) =>
            makeTrackedFakeRuntime(input, {
              index: ++runtimeCount,
              configOptions,
              rejectModel: (value) => value !== "gemini-helium",
              onClose: () => {
                closedRuntimes += 1;
              },
            }),
        });
        const refused = yield* fixture.session
          .startTurn(fixture.turnInput(1, "Invalid model", "gemini-removed"))
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(refused));
        if (Exit.isFailure(refused)) {
          const failureError = Cause.squash(
            refused.cause,
          ) as ProviderAdapter.ProviderAdapterTurnStartError;
          assert.equal(failureError.refusedBeforePrompt, true);
          assert.equal(
            makeProviderFailure({ cause: refused.cause }).message,
            'The agent did not accept the model "gemini-removed". Choose another model for this provider, then retry.',
          );
        }
        assert.equal(runtimeCount, 1);
        assert.equal(closedRuntimes, 0);

        yield* fixture.session.startTurn(
          fixture.turnInput(2, "Valid model on same runtime", "gemini-helium"),
        );
        yield* Queue.take(fixture.terminalQueue);
        yield* Fiber.interrupt(fixture.collector);
        assert.equal(runtimeCount, 1);
        assert.equal(closedRuntimes, 0);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "keeps a healthy runtime alive if it later publishes an empty picker before rejecting a model",
    () =>
      Effect.gen(function* () {
        let runtimeCount = 0;
        let closedRuntimes = 0;
        let controller: FakeAcpRuntimeController | undefined;

        const fixture = yield* openAcpFixture({
          label: "acp-later-empty-picker",
          kind: "generic",
          initialModel: "model-a",
          makeRuntime: (input) =>
            makeTrackedFakeRuntime(input, {
              index: ++runtimeCount,
              configOptions: [
                selectModelOption("model-a", [{ value: "model-a", name: "Model A" }]),
              ],
              rejectModel: (value) => value !== "model-a",
              onCreated: (created) => {
                controller = created;
              },
              onClose: () => {
                closedRuntimes += 1;
              },
            }),
        });

        yield* controller!.emitSessionUpdate({
          sessionUpdate: "config_option_update",
          configOptions: [selectModelOption("", [])],
        });

        const refused = yield* fixture.session
          .startTurn(fixture.turnInput(1, "Invalid model after empty picker", "model-b"))
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(refused));
        if (Exit.isFailure(refused)) {
          assert.equal(
            makeProviderFailure({ cause: refused.cause }).message,
            'The agent did not accept the model "model-b". Choose another model for this provider, then retry.',
          );
        }
        yield* Fiber.interrupt(fixture.collector);
        assert.equal(runtimeCount, 1);
        assert.equal(closedRuntimes, 0);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "tears down and restarts a generic ACP runtime whose model option has an empty choice list",
    () =>
      Effect.gen(function* () {
        let runtimeCount = 0;
        let closedRuntimes = 0;

        const fixture = yield* openAcpFixture({
          label: "acp-empty-choices",
          kind: "generic",
          initialModel: "default",
          resumedSessionId: "session-generic-empty",
          makeRuntime: (input) => {
            const index = ++runtimeCount;
            const online = index >= 2;
            return makeTrackedFakeRuntime(input, {
              index,
              configOptions: [
                selectModelOption(
                  online ? "model-a" : "",
                  online ? [{ value: "model-a", name: "Model A" }] : [],
                ),
              ],
              onClose: () => {
                closedRuntimes += 1;
              },
            });
          },
        });

        const firstAttempt = yield* fixture.session
          .startTurn(fixture.turnInput(1, "Attempt with empty choices", "model-a"))
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(firstAttempt));
        if (Exit.isFailure(firstAttempt)) {
          assert.equal(
            makeProviderFailure({ cause: firstAttempt.cause }).message,
            'The agent started without an available model list, so it could not select "model-a". Check the provider connection and retry.',
          );
        }
        assert.equal(runtimeCount, 1);
        assert.equal(closedRuntimes, 1);

        yield* fixture.session.startTurn(
          fixture.turnInput(2, "Retry with populated choices", "model-a"),
        );
        yield* Queue.take(fixture.terminalQueue);
        yield* Fiber.interrupt(fixture.collector);
        assert.equal(runtimeCount, 2);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "tears down and restarts a generic ACP runtime whose id-only model option has an empty choice list",
    () =>
      Effect.gen(function* () {
        let runtimeCount = 0;
        let closedRuntimes = 0;
        const promptedByRuntime: Array<number> = [];

        const fixture = yield* openAcpFixture({
          label: "acp-id-only-empty-choices",
          kind: "generic",
          initialModel: "default",
          resumedSessionId: "session-generic-id-only-empty",
          makeRuntime: (input) => {
            const index = ++runtimeCount;
            const online = index >= 2;
            return makeTrackedFakeRuntime(input, {
              index,
              configOptions: [
                selectModelOption(
                  online ? "model-a" : "",
                  online ? [{ value: "model-a", name: "Model A" }] : [],
                  null,
                ),
              ],
              onPrompt: (i) => promptedByRuntime.push(i),
              onClose: () => {
                closedRuntimes += 1;
              },
            });
          },
        });

        const firstAttempt = yield* fixture.session
          .startTurn(fixture.turnInput(1, "Attempt with id-only empty choices", "model-a"))
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(firstAttempt));
        if (Exit.isFailure(firstAttempt)) {
          assert.equal(
            makeProviderFailure({ cause: firstAttempt.cause }).message,
            'The agent started without an available model list, so it could not select "model-a". Check the provider connection and retry.',
          );
        }
        assert.equal(runtimeCount, 1);
        assert.equal(closedRuntimes, 1);
        assert.deepEqual(promptedByRuntime, []);

        yield* fixture.session.startTurn(
          fixture.turnInput(2, "Retry with id-only populated choices", "model-a"),
        );
        yield* Queue.take(fixture.terminalQueue);
        yield* Fiber.interrupt(fixture.collector);
        assert.equal(runtimeCount, 2);
        assert.deepEqual(promptedByRuntime, [2]);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "keeps a healthy runtime alive when a setup config write populates models before a later empty picker",
    () =>
      Effect.gen(function* () {
        let runtimeCount = 0;
        let closedRuntimes = 0;
        let controller: FakeAcpRuntimeController | undefined;
        const providerOption = (currentValue: string): EffectAcpSchema.SessionConfigOption => ({
          id: "provider",
          name: "Provider",
          type: "select",
          currentValue,
          options: [
            { value: "p1", name: "Provider 1" },
            { value: "p2", name: "Provider 2" },
          ],
        });

        const fixture = yield* openAcpFixture({
          label: "acp-provider-switch-models",
          kind: "generic",
          initialModel: "default",
          initialOptions: [{ id: "provider", value: "p2" }],
          makeRuntime: (input) =>
            makeTrackedFakeRuntime(input, {
              index: ++runtimeCount,
              configOptions: [providerOption("p1"), selectModelOption("", [])],
              onSetConfigOption: (id, value) =>
                id === "provider" && value === "p2"
                  ? [
                      providerOption("p2"),
                      selectModelOption("model-a", [{ value: "model-a", name: "Model A" }]),
                    ]
                  : undefined,
              rejectModel: (value) => value !== "model-a",
              onCreated: (created) => {
                controller = created;
              },
              onClose: () => {
                closedRuntimes += 1;
              },
            }),
        });

        yield* controller!.emitSessionUpdate({
          sessionUpdate: "config_option_update",
          configOptions: [providerOption("p2"), selectModelOption("", [])],
        });

        const refused = yield* fixture.session
          .startTurn(fixture.turnInput(1, "Invalid model after empty picker", "model-b"))
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(refused));
        if (Exit.isFailure(refused)) {
          assert.equal(
            makeProviderFailure({ cause: refused.cause }).message,
            'The agent did not accept the model "model-b". Choose another model for this provider, then retry.',
          );
        }
        yield* Fiber.interrupt(fixture.collector);
        assert.equal(runtimeCount, 1);
        assert.equal(closedRuntimes, 0);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "preserves legacy session model state when an empty id-only model option is also present",
    () =>
      Effect.gen(function* () {
        let runtimeCount = 0;
        let closedRuntimes = 0;
        const promptedByRuntime: Array<number> = [];

        const fixture = yield* openAcpFixture({
          label: "acp-legacy-models-over-empty-id-only",
          kind: "generic",
          initialModel: "legacy-a",
          makeRuntime: (input) =>
            makeTrackedFakeRuntime(input, {
              index: ++runtimeCount,
              configOptions: [selectModelOption("", [], null)],
              models: {
                currentModelId: "legacy-a",
                availableModels: [{ modelId: "legacy-a", name: "Legacy A" }],
              },
              onPrompt: (i) => promptedByRuntime.push(i),
              onClose: () => {
                closedRuntimes += 1;
              },
            }),
        });

        yield* fixture.session.startTurn(
          fixture.turnInput(1, "Use legacy model despite empty id-only option", "legacy-a"),
        );
        yield* Queue.take(fixture.terminalQueue);
        yield* Fiber.interrupt(fixture.collector);
        assert.equal(runtimeCount, 1);
        assert.equal(closedRuntimes, 0);
        assert.deepEqual(promptedByRuntime, [1]);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "supports custom model selection and in-session model switching on an id-only model option",
    () =>
      Effect.gen(function* () {
        let runtimeCount = 0;
        let controller: FakeAcpRuntimeController | undefined;

        const fixture = yield* openAcpFixture({
          label: "acp-id-only-custom-model",
          kind: "generic",
          initialModel: "model-a",
          customModels: ["custom-model"],
          makeRuntime: (input) =>
            makeTrackedFakeRuntime(input, {
              index: ++runtimeCount,
              configOptions: [
                selectModelOption("model-a", [{ value: "model-a", name: "Model A" }], null),
              ],
              onCreated: (created) => {
                controller = created;
              },
              onClose: () => {},
            }),
        });

        assert.isTrue(
          fixture.session.providerSession.capabilities.sessions.supportsModelSwitchInSession,
        );
        yield* fixture.session.startTurn(
          fixture.turnInput(1, "Use configured custom model", "custom-model"),
        );
        yield* Queue.take(fixture.terminalQueue);
        yield* Fiber.interrupt(fixture.collector);
        assert.deepEqual(controller!.configWrites(), [
          { configId: "model", value: "custom-model" },
        ]);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect("does not overwrite an id-only model selection with a saved model config option", () =>
    Effect.gen(function* () {
      let runtimeCount = 0;
      let controller: FakeAcpRuntimeController | undefined;

      const fixture = yield* openAcpFixture({
        label: "acp-id-only-no-overwrite",
        kind: "generic",
        initialModel: "model-b",
        initialOptions: [{ id: "model", value: "model-a" }],
        makeRuntime: (input) =>
          makeTrackedFakeRuntime(input, {
            index: ++runtimeCount,
            configOptions: [
              selectModelOption(
                "model-a",
                [
                  { value: "model-a", name: "Model A" },
                  { value: "model-b", name: "Model B" },
                ],
                null,
              ),
            ],
            onCreated: (created) => {
              controller = created;
            },
            onClose: () => {},
          }),
      });

      yield* fixture.session.startTurn(
        fixture.turnInput(1, "Keep requested model", "model-b", [
          { id: "model", value: "model-a" },
        ]),
      );
      yield* Queue.take(fixture.terminalQueue);
      yield* Fiber.interrupt(fixture.collector);
      assert.deepEqual(controller!.configWrites(), [{ configId: "model", value: "model-b" }]);
    }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect(
    "keeps a healthy Antigravity runtime alive when its model write populates models before a thinking write clears them",
    () =>
      Effect.gen(function* () {
        let runtimeCount = 0;
        let closedRuntimes = 0;
        const thinkingOption = (currentValue: string): EffectAcpSchema.SessionConfigOption => ({
          id: "thought_level",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue,
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        });

        const fixture = yield* openAcpFixture({
          label: "ag-intermediate-models",
          initialModel: "gemini-4-neon",
          initialOptions: [{ id: "thought_level", value: "high" }],
          makeRuntime: (input) =>
            makeTrackedFakeRuntime(input, {
              index: ++runtimeCount,
              configOptions: [selectModelOption("", [], null), thinkingOption("low")],
              onSetConfigOption: (id, value) => {
                if (id === "model" && value === "gemini-4-neon") {
                  return [
                    selectModelOption(
                      "gemini-4-neon",
                      [{ value: "gemini-4-neon", name: "Gemini Neon" }],
                      null,
                    ),
                    thinkingOption("low"),
                  ];
                }
                if (id === "thought_level" && value === "high") {
                  return [selectModelOption("", [], null), thinkingOption("high")];
                }
                return undefined;
              },
              rejectModel: (value) => value !== "gemini-4-neon",
              onClose: () => {
                closedRuntimes += 1;
              },
            }),
        });

        const refused = yield* fixture.session
          .startTurn(
            fixture.turnInput(1, "Invalid model after intermediate catalog", "gemini-removed"),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(refused));
        if (Exit.isFailure(refused)) {
          assert.equal(
            makeProviderFailure({ cause: refused.cause }).message,
            'The agent did not accept the model "gemini-removed". Choose another model for this provider, then retry.',
          );
        }
        yield* Fiber.interrupt(fixture.collector);
        assert.equal(runtimeCount, 1);
        assert.equal(closedRuntimes, 0);
      }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );

  it.effect("reports agent-declined model switches on an id-only model picker", () =>
    Effect.gen(function* () {
      let runtimeCount = 0;
      const options = [
        selectModelOption(
          "model-a",
          [
            { value: "model-a", name: "Model A" },
            { value: "model-b", name: "Model B" },
          ],
          null,
        ),
      ];

      const fixture = yield* openAcpFixture({
        label: "acp-id-only-declined-switch",
        kind: "generic",
        initialModel: "model-a",
        makeRuntime: (input) =>
          makeTrackedFakeRuntime(input, {
            index: ++runtimeCount,
            configOptions: options,
            onSetConfigOption: () => options,
            onClose: () => {},
          }),
      });

      yield* fixture.session.startTurn(
        fixture.turnInput(1, "Attempt switch that agent declines", "model-b"),
      );
      yield* Queue.take(fixture.terminalQueue);
      yield* Fiber.interrupt(fixture.collector);
      assert.deepEqual(fixture.selectionUpdates, [{ from: "model-b", to: "model-a" }]);
    }).pipe(Effect.scoped, Effect.provide(layerSession)),
  );
});
