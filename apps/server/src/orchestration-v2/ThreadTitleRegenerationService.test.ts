import { assert, describe, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  formatComposerContextHref,
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { createLiveVoiceContextRecord } from "@t3tools/shared/fork/liveVoicePrompt";
import { hostedThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { createAttachmentId } from "../attachmentStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  makeMessage,
  makeProviderThread,
  makeRun,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { placeholderThreadTitle } from "./placeholderThreadTitle.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const projectId = ProjectId.make("project:title-regeneration");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in title regeneration tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

function makeHarness(
  options: {
    readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  } = {},
) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-title-regeneration" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      textGeneration: { generateThreadTitle },
    },
  );
  const createdAt = "2026-06-20T00:00:00.000Z";
  const layerProject = Layer.effectDiscard(
    Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
      projects.apply({
        sequence: 0,
        eventId: EventId.make(`created:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/repo",
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      }),
    ).pipe(Effect.orDie),
  ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(layerDatabase))));
  return {
    layer: Layer.mergeAll(
      layerOrchestrator,
      layerProject,
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      layerDatabase,
    ),
    generateThreadTitle,
  };
}

function createThread(input: {
  readonly command: string;
  readonly thread: string;
  readonly worktreePath?: string;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const threadId = ThreadId.make(input.thread);
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(input.command),
      threadId,
      projectId,
      title: "Seed title",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: input.worktreePath ?? null,
      createdBy: "user",
      creationSource: "web",
    });
    return threadId;
  });
}

function dispatchUserMessage(input: {
  readonly command: string;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext;
}) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(input.command),
      threadId: input.threadId,
      messageId: MessageId.make(`${input.command}:message`),
      text: input.text,
      attachments: input.attachments ?? [],
      ...(input.context === undefined ? {} : { context: input.context }),
      modelSelection,
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
  });
}

/** Records a settled source run with one exchange, as a provider turn would. */
function recordRun(input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly user: string;
  readonly assistant: string;
  readonly status?: "completed" | "rolled_back";
}) {
  return Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make(`${input.threadId}:provider`);
    const message = (role: "user" | "assistant", text: string) =>
      messageUpdatedEvent(
        `${input.runId}:${role}`,
        makeMessage(input.threadId, MessageId.make(`${input.runId}:${role}`), now, {
          runId: input.runId,
          role,
          text,
          createdBy: "user",
          creationSource: "web",
        }),
      );
    yield* eventSink.write({
      events: [
        runEvent(
          `${input.runId}:created`,
          "run.created",
          makeRun(input.threadId, input.runId, now, {
            ordinal: input.ordinal,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`${input.runId}:user`),
            status: input.status ?? "completed",
            completedAt: now,
          }),
        ),
        providerThreadUpdatedEvent(
          `${input.runId}:provider-thread`,
          makeProviderThread(input.threadId, providerThreadId, now, {
            driver: adapter.driver,
            nativeThreadRef: { driver: adapter.driver, nativeId: "native", strength: "strong" },
            lastRunOrdinal: input.ordinal,
          }),
        ),
        message("user", input.user),
        message("assistant", input.assistant),
      ],
    });
  });
}

function armRegeneration(input: { readonly command: string; readonly threadId: ThreadId }) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const requestId = CommandId.make(input.command);
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: requestId,
      threadId: input.threadId,
      regenerateTitle: true,
    });
    return requestId;
  });
}

/** Forks a source thread at its middle run, between a rolled-back run and later work. */
function forkSeededSource(prefix: string, sideChat = false, rollbackPriorRun = true) {
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sourceThreadId = yield* createThread({
      command: `${prefix}:create`,
      thread: `${prefix}:source`,
    });
    yield* recordRun({
      threadId: sourceThreadId,
      runId: RunId.make(`${prefix}:run:0`),
      ordinal: 1,
      user: "Rolled back attempt",
      assistant: "Discarded.",
      status: rollbackPriorRun ? "rolled_back" : "completed",
    });
    yield* TestClock.adjust(1);
    const forkRunId = RunId.make(`${prefix}:run:1`);
    yield* recordRun({
      threadId: sourceThreadId,
      runId: forkRunId,
      ordinal: 2,
      user: "Move session storage from Redis to Postgres",
      assistant: "Sessions now persist in the Postgres sessions table.",
    });
    yield* recordRun({
      threadId: sourceThreadId,
      runId: RunId.make(`${prefix}:run:2`),
      ordinal: 3,
      user: "Later work the fork never saw",
      assistant: "Done.",
    });
    const forkThreadId = ThreadId.make(`${prefix}:target`);
    yield* threads.dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`${prefix}:fork`),
      sourceThreadId,
      targetThreadId: forkThreadId,
      sourcePoint: { type: "run", runId: forkRunId },
      sideChat,
      createdBy: "user",
      creationSource: "web",
    });
    return { sourceThreadId, forkRunId, forkThreadId };
  });
}

describe("ThreadTitleRegenerationService", () => {
  it.effect("keeps a title set before the first message unless it is a placeholder", () =>
    Effect.gen(function* () {
      const seed = "work on this and pr to dev";
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        // An MCP launch names the thread, or leaves a placeholder, and sends no message.
        for (const [key, title, titleRenamed, compactFirst, expectedTitle, generates] of [
          [
            "preset",
            "[API] #4821 - retry webhook deliveries after a timeout",
            false,
            false,
            undefined,
            false,
          ],
          ["placeholder", placeholderThreadTitle("Parent", 0), false, false, seed, true],
          ["named like a placeholder", "Release thread 2", true, false, undefined, false],
          ["named, then compacted", "Release notes", true, true, undefined, false],
          ["draft titled by its /compact", "/compact", false, true, seed, true],
          ["launch named /compact", "/compact", true, true, undefined, false],
        ] as const) {
          const threadId = ThreadId.make(`thread:title:${key}`);
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`command:title:${key}:create`),
            threadId,
            projectId,
            title,
            ...(titleRenamed ? { titleRenamed } : {}),
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "agent",
            creationSource: "mcp",
          });
          if (compactFirst) {
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`command:title:${key}:compact`),
              threadId,
              messageId: MessageId.make(`command:title:${key}:compact:message`),
              text: "/compact",
              titleSeed: "/compact",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });
          }
          const requestId = CommandId.make(`command:title:${key}:message`);
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: requestId,
            threadId,
            messageId: MessageId.make(`command:title:${key}:message:message`),
            text: seed,
            titleSeed: seed,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });

          const settled = yield* threads.getThreadProjection(threadId);
          assert.equal(settled.thread.title, expectedTitle ?? title, key);
          assert.equal(
            (yield* outbox.listByCommandId(requestId)).some(
              (effect) => effect.request.type === "thread-title.generate",
            ),
            generates,
            key,
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("arms and clears the regeneration marker through metadata commands", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threadId = yield* createThread({
          command: "command:title:arm:create",
          thread: "thread:title:arm",
        });

        const firstRequest = yield* armRegeneration({ command: "command:title:arm:1", threadId });
        const armed = yield* threads.getThreadProjection(threadId);
        assert.equal(armed.thread.titleRegeneration?.requestId, firstRequest);
        assert.deepEqual(
          (yield* outbox.listByCommandId(firstRequest)).map((effect) => effect.request),
          [{ type: "thread-title.generate", kind: { type: "regenerate" } }],
        );

        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:arm:abandon"),
          threadId,
          regenerateTitle: false,
        });
        const abandoned = yield* threads.getThreadProjection(threadId);
        assert.isNotOk(abandoned.thread.titleRegeneration);

        yield* armRegeneration({ command: "command:title:arm:2", threadId });
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:arm:rename"),
          threadId,
          title: "Manual title",
        });
        const renamed = yield* threads.getThreadProjection(threadId);
        assert.equal(renamed.thread.title, "Manual title");
        assert.isNotOk(renamed.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("lands the regenerated title from the conversation digest", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "Fresh title" }),
      });
      const fs = yield* FileSystem.FileSystem;
      const existingWorktree = yield* fs.makeTempDirectoryScoped({ prefix: "title-worktree-" });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const cases = [
          { name: "removed", worktreePath: "/repo-worktrees/removed-by-cleanup", cwd: "/repo" },
          { name: "existing", worktreePath: existingWorktree, cwd: existingWorktree },
        ];
        for (const [index, testCase] of cases.entries()) {
          const threadId = yield* createThread({
            command: `command:title:landing:${testCase.name}:create`,
            thread: `thread:title:landing:${testCase.name}`,
            worktreePath: testCase.worktreePath,
          });
          yield* dispatchUserMessage({
            command: `command:title:landing:${testCase.name}:message`,
            threadId,
            text: "Investigate the flaky login test",
          });
          const requestId = yield* armRegeneration({
            command: `command:title:landing:${testCase.name}:1`,
            threadId,
          });

          yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

          const call = harness.generateThreadTitle.mock.calls[index]?.[0];
          assert.equal(call?.previousTitle, "Seed title");
          assert.equal(call?.cwd, testCase.cwd);
          assert.include(call?.message, "USER:\nInvestigate the flaky login test");
          const projection = yield* threads.getThreadProjection(threadId);
          assert.equal(projection.thread.title, "Fresh title");
          assert.isNotOk(projection.thread.titleRegeneration);
          assert.deepInclude(projection.thread.lastTitleRegeneration, {
            requestId,
            status: "renamed",
          });
        }
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([{ name: "its first message", followUp: true }])(
    "titles a fork with $name from the source history up to the fork point",
    ({ followUp }) =>
      Effect.gen(function* () {
        const harness = makeHarness();
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
          const { forkThreadId } = yield* forkSeededSource("thread:title:fork");
          const requestId = CommandId.make("command:title:fork:request");
          const messageId = MessageId.make("command:title:fork:request:message");
          if (followUp) {
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: requestId,
              threadId: forkThreadId,
              messageId,
              text: "Try SQLite instead",
              titleSeed: "Try SQLite instead",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });
          } else {
            yield* armRegeneration({ command: requestId, threadId: forkThreadId });
          }

          yield* titleRegeneration.execute({
            threadId: forkThreadId,
            requestId,
            kind: followUp ? { type: "initial", messageId } : { type: "regenerate" },
          });

          const call = harness.generateThreadTitle.mock.calls[0]?.[0];
          assert.equal(call?.message, followUp ? "Try SQLite instead" : "");
          assert.equal(call?.forkSource?.title, "Seed title");
          assert.include(call?.forkSource?.history, "Move session storage from Redis to Postgres");
          assert.include(call?.forkSource?.history, "Sessions now persist in the Postgres");
          assert.notInclude(call?.forkSource?.history, "Later work the fork never saw");
          assert.notInclude(call?.forkSource?.history, "Rolled back attempt");
          const fork = yield* threads.getThreadRecords(forkThreadId, []);
          assert.equal(fork.thread.title, "Generated title");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("gives the title model the title of a thread the first message names by id", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const sourceThreadId = yield* createThread({
          command: "command:title:reference:source",
          thread: "02882a58-6774-4857-afe8-f16a56d6bfbe",
        });
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("command:title:reference:rename"),
          threadId: sourceThreadId,
          title: "Fix checkout timeouts",
        });
        const threadId = yield* createThread({
          command: "command:title:reference:create",
          thread: "thread:title:reference",
        });
        yield* dispatchUserMessage({
          command: "command:title:reference:message",
          threadId,
          text: `${sourceThreadId} Continue this thread`,
        });
        const requestId = yield* armRegeneration({ command: "command:title:reference", threadId });
        const messageId = MessageId.make("command:title:reference:message:message");

        yield* titleRegeneration.execute({
          threadId,
          requestId,
          kind: { type: "initial", messageId },
        });

        const call = harness.generateThreadTitle.mock.calls[0]?.[0];
        assert.include(JSON.stringify(call), "Fix checkout timeouts");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("resolves the threads a hosted link or a chip names", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const sourceThreadId = yield* createThread({
          command: "command:title:link:source",
          thread: "mcp:02882a58-6774-4857-afe8-f16a56d6bfbe",
        });
        const link = hostedThreadLink({
          environmentId: EnvironmentId.make("environment-1"),
          threadId: sourceThreadId,
        });
        const chip = threadContextRecord(
          { environmentId: EnvironmentId.make("environment-1"), threadId: sourceThreadId },
          "Old title",
        );
        const cases: ReadonlyArray<{
          readonly name: string;
          readonly text: string;
          readonly context?: OrchestrationMessageContext;
        }> = [
          { name: "link", text: `Continue ${link}` },
          {
            name: "chip",
            text: `Continue [Old title](${formatComposerContextHref("thread", chip.contextId)})`,
            context: { version: 1, records: [chip] },
          },
        ];
        for (const { name, ...message } of cases) {
          const command = `command:title:link:${name}`;
          const threadId = yield* createThread({ command, thread: `thread:title:link:${name}` });
          yield* dispatchUserMessage({ command: `${command}:message`, threadId, ...message });
          const requestId = yield* armRegeneration({ command: `${command}:arm`, threadId });
          yield* titleRegeneration.execute({
            threadId,
            requestId,
            kind: { type: "initial", messageId: MessageId.make(`${command}:message:message`) },
          });
          const call = harness.generateThreadTitle.mock.lastCall?.[0];
          assert.deepEqual(call?.referencedThreadTitles, ["Seed title"], name);
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the name an agent gave its fork, and replaces a fork's stand-in title", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const { sourceThreadId, forkRunId } = yield* forkSeededSource("thread:title:named-fork");
        const seed = "Investigate storage cleanup";
        for (const [key, createdBy, title, expectedTitle] of [
          ["named by an agent", "agent", "Disk space audit", "Disk space audit"],
          ["forked in the app", "user", "Seed title fork", seed],
        ] as const) {
          const threadId = ThreadId.make(`thread:title:named-fork:${key}`);
          yield* threads.dispatch({
            type: "thread.fork",
            commandId: CommandId.make(`command:title:named-fork:${key}`),
            sourceThreadId,
            targetThreadId: threadId,
            sourcePoint: { type: "run", runId: forkRunId },
            title,
            createdBy,
            creationSource: createdBy === "agent" ? "mcp" : "web",
          });
          const requestId = CommandId.make(`command:title:named-fork:${key}:message`);
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: requestId,
            threadId,
            messageId: MessageId.make(`command:title:named-fork:${key}:message:message`),
            text: seed,
            titleSeed: seed,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });

          const settled = yield* threads.getThreadProjection(threadId);
          assert.equal(settled.thread.title, expectedTitle, key);
          assert.equal(
            (yield* outbox.listByCommandId(requestId)).some(
              (effect) => effect.request.type === "thread-title.generate",
            ),
            expectedTitle === seed,
            key,
          );
        }
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("clears the marker and keeps the title when generation fails", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail:
                "Codex CLI command failed: OpenAI Codex\nuser\nConversation text\nmodel unavailable\n",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:failure:create",
          thread: "thread:title:failure",
        });
        yield* dispatchUserMessage({
          command: "command:title:failure:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({ command: "command:title:failure:1", threadId });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        assert.equal(harness.generateThreadTitle.mock.calls.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.equal(projection.thread.title, "Seed title");
        assert.isNotOk(projection.thread.titleRegeneration);
        assert.deepInclude(projection.thread.lastTitleRegeneration, {
          requestId,
          status: "failed",
          message: "model unavailable",
        });
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("keeps the title when the title model declines", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () => Effect.succeed({ title: "Title withheld", declined: true }),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const titleRegeneration = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:declined:create",
          thread: "thread:title:declined",
        });
        yield* dispatchUserMessage({
          command: "command:title:declined:message",
          threadId,
          text: "Some conversation",
        });
        const requestId = yield* armRegeneration({ command: "command:title:declined:1", threadId });

        yield* titleRegeneration.execute({ threadId, requestId, kind: { type: "regenerate" } });

        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          { title: thread.title, status: thread.lastTitleRegeneration?.status },
          { title: "Seed title", status: "failed" },
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("retries an initial title after a transient failure", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        generateTitle: () =>
          Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail: "Codex CLI request timed out.",
            }),
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:timeout:create",
          thread: "thread:title:timeout",
        });
        yield* dispatchUserMessage({
          command: "command:title:timeout:message",
          threadId,
          text: "Fix the flaky login test",
        });
        const requestId = yield* armRegeneration({ command: "command:title:timeout", threadId });
        const messageId = MessageId.make("command:title:timeout:message:message");

        const fiber = yield* Effect.forkChild(
          service.execute({ threadId, requestId, kind: { type: "initial", messageId } }),
        );
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(fiber);

        assert.equal(harness.generateThreadTitle.mock.calls.length, 3);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("clears the initial title marker within a minute when the provider hangs", () =>
    Effect.gen(function* () {
      // Text generation runners give up on their own only after 180 seconds.
      const harness = makeHarness({
        generateTitle: () =>
          Effect.sleep("180 seconds").pipe(
            Effect.andThen(
              Effect.fail(
                new TextGenerationError({
                  operation: "generateThreadTitle",
                  detail: "Codex CLI request timed out.",
                }),
              ),
            ),
          ),
      });
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;
        const threadId = yield* createThread({
          command: "command:title:hang:create",
          thread: "thread:title:hang",
        });
        yield* dispatchUserMessage({
          command: "command:title:hang:message",
          threadId,
          text: "Fix the flaky login test",
        });
        const requestId = yield* armRegeneration({ command: "command:title:hang", threadId });
        const messageId = MessageId.make("command:title:hang:message:message");

        const fiber = yield* Effect.forkChild(
          service.execute({ threadId, requestId, kind: { type: "initial", messageId } }),
        );
        yield* TestClock.adjust("1 minute");
        const projection = yield* threads.getThreadProjection(threadId);
        yield* Fiber.interrupt(fiber);

        assert.isNotOk(projection.thread.titleRegeneration);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "waits for voice transcription before generating the initial title and uses completed transcripts",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          generateTitle: () => Effect.succeed({ title: "Fix login timeout" }),
        });
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;

          for (const variant of ["composer-chip", "live-voice"] as const) {
            const threadId = ThreadId.make(`thread:title:voice-initial:${variant}`);
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`command:title:voice-initial:${variant}:create`),
              threadId,
              projectId,
              title: "New thread",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const recording = {
              type: "file" as const,
              id: createAttachmentId(threadId)!,
              name:
                variant === "live-voice"
                  ? "live-voice-1734300000000.wav"
                  : "recording-1734300000000.wav",
              mimeType: "audio/wav",
              sizeBytes: 32_044,
            };
            const chip = {
              kind: "file" as const,
              contextId: ComposerContextId.make(`file_${recording.id}`),
              label: "Voice",
            };
            const dispatchCommandId = CommandId.make(
              `command:title:voice-initial:${variant}:message`,
            );
            const messageId = MessageId.make(`message:title:voice-initial:${variant}`);
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: dispatchCommandId,
              threadId,
              messageId,
              text:
                variant === "live-voice"
                  ? ATTACHMENT_ONLY_BOOTSTRAP_PROMPT
                  : formatComposerContextReference(chip),
              titleSeed: variant === "live-voice" ? "Untitled thread" : "Voice",
              attachments: [recording],
              context:
                variant === "live-voice"
                  ? {
                      version: 1,
                      records: [
                        createLiveVoiceContextRecord({
                          chunkRole: "preliminary",
                          utteranceId: "utt-initial-title",
                        }),
                      ],
                    }
                  : {
                      version: 1,
                      records: [
                        {
                          ...chip,
                          version: 1,
                          attachmentId: recording.id,
                          name: recording.name,
                          mimeType: recording.mimeType,
                          sizeBytes: recording.sizeBytes,
                        },
                      ],
                    },
              modelSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });

            const pendingProjection = yield* threads.getThreadProjection(threadId);
            assert.isNull(pendingProjection.thread.titleRegeneration, variant);
            assert.isFalse(
              (yield* outbox.listByCommandId(dispatchCommandId)).some(
                (effect) => effect.request.type === "thread-title.generate",
              ),
              variant,
            );

            const attempt =
              pendingProjection.messages[0]?.voiceTranscripts?.[recording.id]?.updatedAt;
            assert.isString(attempt, variant);
            yield* threads.dispatch({
              type: "thread.voice-transcript.apply",
              commandId: CommandId.make(`command:title:voice-initial:${variant}:apply`),
              threadId,
              messageId,
              attachmentId: recording.id,
              attempt: attempt!,
              outcome: {
                status: "completed",
                transcript: "Fix the login timeout bug on mobile",
              },
            });

            const armedProjection = yield* threads.getThreadProjection(threadId);
            const requestId = armedProjection.thread.titleRegeneration?.requestId;
            assert.isDefined(requestId, variant);
            const queued = yield* outbox.get(`effect:${requestId}:thread-title.generate`);
            assert.deepEqual(
              Option.getOrUndefined(queued)?.request,
              {
                type: "thread-title.generate",
                kind: { type: "initial", messageId },
              },
              variant,
            );

            yield* service.execute({
              threadId,
              requestId: requestId!,
              kind: { type: "initial", messageId },
            });

            const call = harness.generateThreadTitle.mock.lastCall?.[0];
            assert.equal(call?.message, "Fix the login timeout bug on mobile", variant);
            assert.deepEqual(call?.attachments, [], variant);
            const titled = yield* threads.getThreadProjection(threadId);
            assert.equal(titled.thread.title, "Fix login timeout", variant);
            assert.isNull(titled.thread.titleRegeneration, variant);
          }
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "waits for every recording on the opening message, handles failures/retries, and uses transcripts on regenerate",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          generateTitle: () => Effect.succeed({ title: "Fix billing webhook" }),
        });
        yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const service = yield* ThreadTitleRegeneration.ThreadTitleRegenerationService;

          const multiThreadId = ThreadId.make("thread:title:voice-multi");
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("command:title:voice-multi:create"),
            threadId: multiThreadId,
            projectId,
            title: "New thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const clipA = {
            type: "file" as const,
            id: createAttachmentId(multiThreadId)!,
            name: "recording-1734300000001.wav",
            mimeType: "audio/wav",
            sizeBytes: 16_044,
          };
          const clipB = {
            type: "file" as const,
            id: createAttachmentId(multiThreadId)!,
            name: "recording-1734300000002.wav",
            mimeType: "audio/wav",
            sizeBytes: 16_044,
          };
          const multiMessageId = MessageId.make("message:title:voice-multi");
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:title:voice-multi:dispatch"),
            threadId: multiThreadId,
            messageId: multiMessageId,
            text: "",
            titleSeed: "Voice",
            attachments: [clipA, clipB],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });
          const multiPending = yield* threads.getThreadProjection(multiThreadId);
          const attemptA = multiPending.messages[0]!.voiceTranscripts![clipA.id]!.updatedAt;
          const attemptB = multiPending.messages[0]!.voiceTranscripts![clipB.id]!.updatedAt;
          yield* threads.dispatch({
            type: "thread.voice-transcript.apply",
            commandId: CommandId.make("command:title:voice-multi:apply-a"),
            threadId: multiThreadId,
            messageId: multiMessageId,
            attachmentId: clipA.id,
            attempt: attemptA,
            outcome: { status: "completed", transcript: "Fix the billing webhook" },
          });
          assert.isNull(
            (yield* threads.getThreadProjection(multiThreadId)).thread.titleRegeneration,
          );
          yield* threads.dispatch({
            type: "thread.voice-transcript.apply",
            commandId: CommandId.make("command:title:voice-multi:apply-b"),
            threadId: multiThreadId,
            messageId: multiMessageId,
            attachmentId: clipB.id,
            attempt: attemptB,
            outcome: { status: "completed", transcript: "and retry failed deliveries" },
          });
          const multiRequestId = (yield* threads.getThreadProjection(multiThreadId)).thread
            .titleRegeneration?.requestId;
          assert.isDefined(multiRequestId);
          yield* service.execute({
            threadId: multiThreadId,
            requestId: multiRequestId!,
            kind: { type: "initial", messageId: multiMessageId },
          });
          const multiCall = harness.generateThreadTitle.mock.lastCall?.[0];
          assert.include(multiCall?.message, "Fix the billing webhook");
          assert.include(multiCall?.message, "and retry failed deliveries");
          assert.deepEqual(multiCall?.attachments, []);

          const regenRequestId = yield* armRegeneration({
            command: "command:title:voice-multi:regen",
            threadId: multiThreadId,
          });
          yield* service.execute({
            threadId: multiThreadId,
            requestId: regenRequestId,
            kind: { type: "regenerate" },
          });
          const regenCall = harness.generateThreadTitle.mock.lastCall?.[0];
          assert.include(regenCall?.message, "Fix the billing webhook");
          assert.notInclude(regenCall?.message, "voice message (not transcribed)");
          assert.deepEqual(regenCall?.attachments, []);

          const retryThreadId = ThreadId.make("thread:title:voice-retry");
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("command:title:voice-retry:create"),
            threadId: retryThreadId,
            projectId,
            title: "New thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const retryClip = {
            type: "file" as const,
            id: createAttachmentId(retryThreadId)!,
            name: "recording-1734300000003.wav",
            mimeType: "audio/wav",
            sizeBytes: 16_044,
          };
          const retryMessageId = MessageId.make("message:title:voice-retry");
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:title:voice-retry:dispatch"),
            threadId: retryThreadId,
            messageId: retryMessageId,
            text: "",
            titleSeed: "Voice",
            attachments: [retryClip],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });
          const firstAttempt = (yield* threads.getThreadProjection(retryThreadId)).messages[0]!
            .voiceTranscripts![retryClip.id]!.updatedAt;
          yield* threads.dispatch({
            type: "thread.voice-transcript.apply",
            commandId: CommandId.make("command:title:voice-retry:fail"),
            threadId: retryThreadId,
            messageId: retryMessageId,
            attachmentId: retryClip.id,
            attempt: firstAttempt,
            outcome: { status: "failed", error: "transient error" },
          });
          assert.isNull(
            (yield* threads.getThreadProjection(retryThreadId)).thread.titleRegeneration,
          );
          yield* TestClock.adjust("1 second");
          yield* threads.dispatch({
            type: "thread.voice-transcript.retry",
            commandId: CommandId.make("command:title:voice-retry:retry"),
            threadId: retryThreadId,
            messageId: retryMessageId,
            attachmentId: retryClip.id,
          });
          const retryAttempt = (yield* threads.getThreadProjection(retryThreadId)).messages[0]!
            .voiceTranscripts![retryClip.id]!.updatedAt;
          yield* threads.dispatch({
            type: "thread.voice-transcript.apply",
            commandId: CommandId.make("command:title:voice-retry:succeed"),
            threadId: retryThreadId,
            messageId: retryMessageId,
            attachmentId: retryClip.id,
            attempt: retryAttempt,
            outcome: { status: "completed", transcript: "Fix billing webhook retries" },
          });
          const retryRequestId = (yield* threads.getThreadProjection(retryThreadId)).thread
            .titleRegeneration?.requestId;
          assert.isDefined(retryRequestId);
          assert.isTrue(
            Option.isSome(yield* outbox.get(`effect:${retryRequestId}:thread-title.generate`)),
          );

          for (const kind of ["preset", "renamed"] as const) {
            const guardedThreadId = ThreadId.make(`thread:title:voice-guard:${kind}`);
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`command:title:voice-guard:${kind}:create`),
              threadId: guardedThreadId,
              projectId,
              title: kind === "preset" ? "[API] #4821 - preset title" : "New thread",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "agent",
              creationSource: "mcp",
            });
            const guardClip = {
              type: "file" as const,
              id: createAttachmentId(guardedThreadId)!,
              name: "recording-1734300000004.wav",
              mimeType: "audio/wav",
              sizeBytes: 16_044,
            };
            const guardMessageId = MessageId.make(`message:title:voice-guard:${kind}`);
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`command:title:voice-guard:${kind}:dispatch`),
              threadId: guardedThreadId,
              messageId: guardMessageId,
              text: "",
              titleSeed: "Voice",
              attachments: [guardClip],
              modelSelection,
              dispatchMode: { type: "defer_start" },
              createdBy: "user",
              creationSource: "web",
            });
            if (kind === "renamed") {
              yield* threads.dispatch({
                type: "thread.metadata.update",
                commandId: CommandId.make(`command:title:voice-guard:${kind}:rename`),
                threadId: guardedThreadId,
                title: "User chosen title",
              });
            }
            const guardAttempt = (yield* threads.getThreadProjection(guardedThreadId)).messages[0]!
              .voiceTranscripts![guardClip.id]!.updatedAt;
            yield* threads.dispatch({
              type: "thread.voice-transcript.apply",
              commandId: CommandId.make(`command:title:voice-guard:${kind}:apply`),
              threadId: guardedThreadId,
              messageId: guardMessageId,
              attachmentId: guardClip.id,
              attempt: guardAttempt,
              outcome: { status: "completed", transcript: "Some spoken words" },
            });
            const afterGuard = yield* threads.getThreadProjection(guardedThreadId);
            assert.isNotOk(afterGuard.thread.titleRegeneration, kind);
            assert.equal(
              afterGuard.thread.title,
              kind === "preset" ? "[API] #4821 - preset title" : "User chosen title",
              kind,
            );
          }

          const mixedThreadId = ThreadId.make("thread:title:voice-mixed-fail");
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("command:title:voice-mixed-fail:create"),
            threadId: mixedThreadId,
            projectId,
            title: "New thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const mixedClip = {
            type: "file" as const,
            id: createAttachmentId(mixedThreadId)!,
            name: "recording-1734300000005.wav",
            mimeType: "audio/wav",
            sizeBytes: 16_044,
          };
          const mixedMessageId = MessageId.make("message:title:voice-mixed-fail");
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:title:voice-mixed-fail:dispatch"),
            threadId: mixedThreadId,
            messageId: mixedMessageId,
            text: "Fix checkout timeout",
            titleSeed: "Fix checkout timeout",
            attachments: [mixedClip],
            modelSelection,
            dispatchMode: { type: "defer_start" },
            createdBy: "user",
            creationSource: "web",
          });
          assert.isNull(
            (yield* threads.getThreadProjection(mixedThreadId)).thread.titleRegeneration,
          );
          const mixedAttempt = (yield* threads.getThreadProjection(mixedThreadId)).messages[0]!
            .voiceTranscripts![mixedClip.id]!.updatedAt;
          yield* threads.dispatch({
            type: "thread.voice-transcript.apply",
            commandId: CommandId.make("command:title:voice-mixed-fail:apply"),
            threadId: mixedThreadId,
            messageId: mixedMessageId,
            attachmentId: mixedClip.id,
            attempt: mixedAttempt,
            outcome: { status: "failed", error: "provider unavailable" },
          });
          const mixedRequestId = (yield* threads.getThreadProjection(mixedThreadId)).thread
            .titleRegeneration?.requestId;
          assert.isDefined(mixedRequestId);
          yield* service.execute({
            threadId: mixedThreadId,
            requestId: mixedRequestId!,
            kind: { type: "initial", messageId: mixedMessageId },
          });
          const mixedCall = harness.generateThreadTitle.mock.lastCall?.[0];
          assert.equal(mixedCall?.message, "Fix checkout timeout");
          assert.deepEqual(mixedCall?.attachments, []);

          const editThreadId = ThreadId.make("thread:title:voice-edit");
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make("command:title:voice-edit:create"),
            threadId: editThreadId,
            projectId,
            title: "New thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const editClip = {
            type: "file" as const,
            id: createAttachmentId(editThreadId)!,
            name: "recording-1734300000006.wav",
            mimeType: "audio/wav",
            sizeBytes: 16_044,
          };
          const editMessageId = MessageId.make("message:title:voice-edit");
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:title:voice-edit:compact"),
            threadId: editThreadId,
            messageId: MessageId.make("message:title:voice-edit:compact"),
            text: "/compact",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:title:voice-edit:dispatch"),
            threadId: editThreadId,
            messageId: editMessageId,
            text: "",
            titleSeed: "Voice",
            attachments: [editClip],
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          const editRunId = (yield* threads.getThreadProjection(editThreadId)).runs.find(
            (run) => run.userMessageId === editMessageId,
          )!.id;
          yield* threads.dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make("command:title:voice-edit:edit"),
            threadId: editThreadId,
            runId: editRunId,
            text: "Replace voice note with typed request",
            attachments: [],
          });
          const editRequestId = (yield* threads.getThreadProjection(editThreadId)).thread
            .titleRegeneration?.requestId;
          assert.isDefined(editRequestId);
          yield* service.execute({
            threadId: editThreadId,
            requestId: editRequestId!,
            kind: { type: "initial", messageId: editMessageId },
          });
          const editCall = harness.generateThreadTitle.mock.lastCall?.[0];
          assert.equal(editCall?.message, "Replace voice note with typed request");
          assert.deepEqual(editCall?.attachments, []);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
