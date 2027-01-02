// oxlint-disable effecttsgo/node-builtin-import -- seeds and reads attachment files synchronously to assert what intake stored
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2Command,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as VoiceDuplexService from "../fork/voiceDuplex/VoiceDuplexService.ts";
import * as VoiceDuplexTestkit from "../fork/voiceDuplex/voiceDuplex.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(VoiceDuplexTestkit.layerSingleAgent),
);

function makeIntakeRuntime(captured: Array<OrchestrationV2ServerCommand>) {
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-message-intake" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of({
        ...threads,
        dispatch: (command) => {
          captured.push(command);
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Stop after intake",
            }),
          );
        },
      });
    }),
  ).pipe(Layer.provide(baseRuntime));
  return Layer.merge(baseRuntime, decoratedThreads);
}

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-answer");
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:answer:thread", makeThread(threadId, now), now)],
      });
      yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-1"),
        threadId,
        requestId: RuntimeRequestId.make("request-1"),
        answers: { q: ["Selected option"] },
        attachmentsByQuestionId: {
          q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
        },
      }).pipe(Effect.result);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));

    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");
    if (command.type !== "runtime-request.respond") return;
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });
    expect(path).not.toBeNull();
    expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(path)}`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-ambiguous");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const result = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:ambiguous:thread", makeThread(threadId, now), now)],
      });
      return yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-ambiguous"),
        threadId,
        requestId: RuntimeRequestId.make("request-ambiguous"),
        answers: { q: ["one"] },
        attachmentsByQuestionId: {
          q: [
            {
              type: "image",
              id: pendingId,
              name: "screen.png",
              mimeType: "image/png",
              sizeBytes: 3,
            },
          ],
        },
      }).pipe(Effect.result);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));

    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );
    expect(threadFiles).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends a guest message with the guest's files, never ones the client names", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const threadId = ThreadId.make("thread-guest");
    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${guestFile.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const guestThread = makeThread(threadId, now, {
      guestShare: {
        id: GuestShareId.make("share:guest-files"),
        host: "guest.example.test",
        createdAt: nowIso,
        expiresAt: DateTime.formatIso(DateTime.add(now, { hours: 24 })),
        guestName: "Guest",
        messages: [
          {
            id: guestMessageId,
            text: "",
            status: "pending",
            submittedAt: nowIso,
            attachments: [guestFile],
          },
        ],
      },
    });

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:guest:thread", guestThread, now)],
      });
      const send = dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("send-guest-message"),
        threadId,
        messageId: MessageId.make("message-guest"),
        guestMessageId,
        text: "",
        attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      }).pipe(Effect.flip);

      yield* send;
      expect(captured).toMatchObject([{ type: "message.dispatch", attachments: [guestFile] }]);

      yield* sink.write({
        events: [
          {
            id: EventId.make("intake:guest:deleted"),
            type: "thread.deleted",
            threadId,
            occurredAt: now,
            payload: { ...guestThread, deletedAt: now },
          },
        ],
      });
      expect((yield* send)._tag).toBe("AttachmentClaimError");
      expect(captured).toHaveLength(1);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-sign-out-edit");
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const config = yield* ServerConfig.ServerConfig;
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${image.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const attachedRunId = RunId.make("attached");
      const bareRunId = RunId.make("bare");
      const attachedMessageId = MessageId.make("attached");
      const bareMessageId = MessageId.make("bare");
      const thread = makeThread(threadId, now);
      yield* sink.write({
        events: [
          threadCreatedEvent("intake:logout:thread", thread, now),
          messageUpdatedEvent(
            "intake:logout:msg:attached",
            makeMessage(threadId, attachedMessageId, now, {
              runId: attachedRunId,
              role: "user",
              text: "first",
              attachments: [image],
            }),
            now,
          ),
          messageUpdatedEvent(
            "intake:logout:msg:bare",
            makeMessage(threadId, bareMessageId, now, {
              runId: bareRunId,
              role: "user",
              text: "second",
              attachments: [],
            }),
            now,
          ),
          runEvent(
            "intake:logout:run:attached",
            "run.created",
            makeRun(threadId, attachedRunId, now, {
              ordinal: 1,
              userMessageId: attachedMessageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            }),
            now,
          ),
          runEvent(
            "intake:logout:run:bare",
            "run.created",
            makeRun(threadId, bareRunId, now, {
              ordinal: 2,
              userMessageId: bareMessageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            }),
            now,
          ),
        ],
      });
      // Record an accepted command receipt for a run that already left the queue.
      yield* sink.commitCommand({
        commandId: CommandId.make("edit-replayed-false"),
        commandType: "queued-run.edit",
        threadId,
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("intake:logout:replayed-receipt"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: thread,
          },
        ],
      });

      // The edit omits `attachments`, as an older client's does, so the queued ones stay.
      const edit = (run: string, managesProviders: boolean) =>
        dispatchCommand(
          {
            type: "queued-run.edit",
            commandId: CommandId.make(`edit-${run}-${managesProviders}`),
            threadId,
            runId: RunId.make(run),
            text: " /LOGOUT ",
          },
          { managesProviders },
        ).pipe(Effect.flip);

      expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
      expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
      expect(captured).toEqual([]);
      yield* edit("attached", false);
      yield* edit("bare", true);
      // A retry of an accepted edit reaches its receipt after its run left the queue.
      yield* edit("replayed", false);
      // The kept files are pinned, so an edit racing this one cannot strip them afterwards.
      expect(captured).toMatchObject([
        { runId: "attached", attachments: [image] },
        { runId: "bare" },
        { runId: "replayed" },
      ]);
      expect(captured[1]).not.toHaveProperty("attachments");
      expect(captured[2]).not.toHaveProperty("attachments");
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "a retried attachment send reports the original rejection, not a request id conflict",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread-rejected-send"), now);
      const commandId = CommandId.make("send-rejected");
      const result = yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [threadCreatedEvent("intake:rejected-send:thread", thread, now)],
        });
        // The first attempt was refused by dispatch: a rejected receipt, no message and no run.
        yield* sink.commitRejectedCommand({
          commandId,
          threadId: thread.id,
          commandType: "message.dispatch",
          rejectedAt: now,
          error: "The original reason.",
        });
        const send = yield* ThreadMessageIntake.makeAttachmentSender;
        return yield* send({
          retryable: true,
          projectId: thread.projectId,
          threadId: thread.id,
          commandId,
          messageId: MessageId.make("message-rejected-send"),
          text: "",
          attachments: [],
          mode: "auto",
          createdBy: "agent",
          creationSource: "mcp",
        }).pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "thread-message-intake-rejected-send" },
            ProviderAdapterRegistry.layerFromAdapters([]),
            { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
          ),
        ),
      );

      expect(result._tag).not.toBe("AttachmentSendConflictError");
      expect(result.message).toContain("The original reason.");
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a cancelled replay keeps the accepted attachment and drops only its own copy", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-replay");
    const messageId = MessageId.make("replayed");
    const commandId = CommandId.make("dispatch-replay");
    const id = ChatAttachmentId.make(createPendingAttachmentId());
    const upload = {
      type: "image" as const,
      id,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const stored = { ...upload, id: ChatAttachmentId.make(createAttachmentId(threadId)!) };
    const storedPath = NodePath.join(config.attachmentsDir, `${stored.id}.png`);
    NodeFS.writeFileSync(storedPath, new Uint8Array([1, 2, 3]));
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("replay:thread", makeThread(threadId, now), now)],
      });
      const command: OrchestrationV2Command = {
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        text: "photo",
        attachments: [upload],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      };
      // Pause after the retry claimed its own copy, then commit the original.
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const claimed = yield* Deferred.make<void>();
      const retry = yield* dispatchCommand(command).pipe(
        Effect.provideService(ThreadManagementService.ThreadManagementService, {
          ...threads,
          dispatch: () => Deferred.succeed(claimed, undefined).pipe(Effect.andThen(Effect.never)),
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(claimed);
      yield* sink.commitCommand({
        commandId,
        commandType: "message.dispatch",
        threadId,
        acceptedAt: now,
        effects: [],
        events: [
          messageUpdatedEvent(
            "replay:message",
            makeMessage(threadId, messageId, now, {
              role: "user",
              text: "photo",
              attachments: [stored],
            }),
            now,
          ),
        ],
      });
      yield* Fiber.interrupt(retry);
    }).pipe(Effect.provide(makeIntakeRuntime([])));
    expect(
      NodeFS.readdirSync(config.attachmentsDir).filter((file) => file.startsWith("thread-replay-")),
    ).toEqual([NodePath.basename(storedPath)]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect.each(["edit", "send", "refused send", "stored edit"] as const)(
  "an interrupted %s leaves only attachment copies a message uses",
  (kind) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread-cut-off");
      const commandId = CommandId.make("cut-off");
      const id = ChatAttachmentId.make(createPendingAttachmentId());
      const upload = {
        type: "image" as const,
        id,
        name: "photo.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      NodeFS.writeFileSync(
        NodePath.join(config.attachmentsDir, `${id}.png`),
        new Uint8Array([1, 2, 3]),
      );
      const copies = () =>
        NodeFS.readdirSync(config.attachmentsDir).filter((file) =>
          file.startsWith("thread-cut-off-"),
        );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [threadCreatedEvent("cut-off:thread", makeThread(threadId, now), now)],
        });
        if (kind === "stored edit") {
          const run = makeRun(threadId, RunId.make("run-cut-off"), now, { status: "queued" });
          yield* sink.write({
            events: [
              runEvent("cut-off:run", "run.created", run),
              messageUpdatedEvent(
                "cut-off:message",
                makeMessage(threadId, run.userMessageId, now, { role: "user", runId: run.id }),
                now,
              ),
            ],
          });
        }
        if (kind === "refused send") {
          yield* sink.commitRejectedCommand({
            commandId,
            threadId,
            commandType: "message.dispatch",
            rejectedAt: now,
            error: "The original reason.",
          });
        }
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const claimed = yield* Deferred.make<void>();
        const request = yield* dispatchCommand(
          kind === "edit" || kind === "stored edit"
            ? {
                type: "queued-run.edit",
                commandId,
                threadId,
                runId: RunId.make("run-cut-off"),
                text: "photo",
                attachments: [upload],
              }
            : {
                type: "message.dispatch",
                commandId,
                threadId,
                messageId: MessageId.make("message-cut-off"),
                text: "photo",
                attachments: [upload],
                dispatchMode: { type: "queue_after_active" },
                createdBy: "user",
                creationSource: "web",
              },
        ).pipe(
          Effect.provideService(ThreadManagementService.ThreadManagementService, {
            ...threads,
            // Waits like a dispatch behind the thread lock, or loses the result of a stored edit.
            dispatch: (command) =>
              (kind === "stored edit" ? threads.dispatch(command) : Effect.void).pipe(
                Effect.andThen(Deferred.succeed(claimed, undefined)),
                Effect.andThen(Effect.never),
              ),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(claimed);
        expect(copies()).toHaveLength(1);
        yield* Fiber.interrupt(request);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "thread-message-intake-cut-off" },
            ProviderAdapterRegistry.layerFromAdapters([]),
            { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
          ),
        ),
      );
      expect(copies()).toHaveLength(kind === "stored edit" ? 1 : 0);
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("replays an accepted queued-run.edit receipt even after its pending upload expires", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread-edit-replay"), now);
    const commandId = CommandId.make("edit-replay-pending");
    const pendingUpload = {
      type: "image" as const,
      id: ChatAttachmentId.make(createPendingAttachmentId()!),
      name: "expired.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const { replayed, missing } = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:edit-replay:thread", thread, now)],
      });
      yield* sink.commitCommand({
        commandId,
        commandType: "queued-run.edit",
        threadId: thread.id,
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("intake:edit-replay:event"),
            type: "thread.metadata-updated",
            threadId: thread.id,
            occurredAt: now,
            payload: thread,
          },
        ],
      });
      const edit = (id: CommandId) =>
        dispatchCommand({
          type: "queued-run.edit",
          commandId: id,
          threadId: thread.id,
          runId: RunId.make("queued-edit-replay"),
          text: "edited",
          attachments: [pendingUpload],
        });
      return {
        replayed: yield* edit(commandId),
        missing: yield* edit(CommandId.make("edit-missing-pending")).pipe(Effect.flip),
      };
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-message-intake-edit-replay" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ),
      ),
    );

    expect(replayed.replayed).toBe(true);
    expect(replayed.storedEvents.map((entry) => entry.event.id)).toEqual([
      EventId.make("intake:edit-replay:event"),
    ]);
    expect(missing._tag).toBe("AttachmentClaimError");
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "launchThread replays accepted launches after pending upload expiry and rejects unaccepted reused drafts",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const pendingUpload = {
        type: "image" as const,
        id: ChatAttachmentId.make(createPendingAttachmentId()!),
        name: "expired.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      const launchCalls: Array<CommandId> = [];
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "thread-message-intake-launch-replay" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      );
      const launchLayer = Layer.effect(
        ThreadLaunch.ThreadLaunchService,
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          return ThreadLaunch.ThreadLaunchService.of({
            launch: (input) => {
              launchCalls.push(input.commandId);
              const threadId = input.threadId!;
              return threads.getThreadProjection(threadId).pipe(
                Effect.orDie,
                Effect.map((projection) => ({ threadId, projection, resumed: true })),
              );
            },
            admitChild: () => Effect.undefined,
            checkWorktreeBase: () => Effect.void,
            isNonGitProject: () => Effect.succeed(false),
            childWorktreeRepositories: () => Effect.undefined,
            resolveClientWorkspaceStrategy: (input) =>
              Effect.succeed(
                input.workspaceStrategy.type === "worktree"
                  ? {
                      ...input.workspaceStrategy,
                      baseRef: input.workspaceStrategy.baseRef ?? "HEAD",
                    }
                  : input.workspaceStrategy,
              ),
            retryPreparation: () => Effect.die("unused"),
            prepareRun: () => Effect.void,
          });
        }),
      ).pipe(Layer.provide(baseRuntime));

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const newThreadId = ThreadId.make("thread-launch-new");
        const newThread = makeThread(newThreadId, now);
        const newCommandId = CommandId.make("launch-new-accepted");
        const newRunId = RunId.make("run-launch-new");
        const newMessageId = MessageId.make("msg-launch-new");
        yield* sink.commitCommand({
          commandId: newCommandId,
          commandType: "thread.create",
          threadId: newThreadId,
          acceptedAt: now,
          effects: [],
          events: [
            threadCreatedEvent("intake:launch-new:thread", newThread, now),
            runEvent(
              "intake:launch-new:run",
              "run.created",
              makeRun(newThreadId, newRunId, now, { userMessageId: newMessageId }),
              now,
            ),
          ],
        });

        const baseInput = (
          commandId: CommandId,
          threadId: ThreadId,
          reuseExistingThread?: boolean,
        ): ThreadLaunch.ThreadLaunchInput => ({
          commandId,
          threadId,
          ...(reuseExistingThread === undefined ? {} : { reuseExistingThread }),
          projectId: newThread.projectId,
          title: "Launch",
          modelSelection: newThread.modelSelection,
          runtimeMode: newThread.runtimeMode,
          interactionMode: newThread.interactionMode,
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId: MessageId.make(`${commandId}:msg`),
            text: "hi",
            attachments: [pendingUpload],
          },
          createdBy: "user",
          creationSource: "web",
        });

        const replayedNew = yield* ThreadMessageIntake.launchThread(
          baseInput(newCommandId, newThreadId),
        );
        expect(replayedNew.resumed).toBe(true);

        // An empty thread.create followed by a run from a different command must NOT count as accepted.
        const emptyLaunchId = ThreadId.make("thread-launch-empty-then-run");
        const emptyLaunch = makeThread(emptyLaunchId, now);
        const emptyLaunchCmd = CommandId.make("launch-empty-cmd");
        yield* sink.commitCommand({
          commandId: emptyLaunchCmd,
          commandType: "thread.create",
          threadId: emptyLaunchId,
          acceptedAt: now,
          effects: [],
          events: [threadCreatedEvent("intake:empty-launch:thread", emptyLaunch, now)],
        });
        yield* sink.commitCommand({
          commandId: CommandId.make("separate-send-cmd"),
          commandType: "message.dispatch",
          threadId: emptyLaunchId,
          acceptedAt: now,
          effects: [],
          events: [
            runEvent(
              "intake:empty-launch:other-run",
              "run.created",
              makeRun(emptyLaunchId, RunId.make("run-separate"), now, {
                userMessageId: MessageId.make("msg-separate"),
              }),
              now,
            ),
          ],
        });
        const emptyLaunchError = yield* ThreadMessageIntake.launchThread(
          baseInput(emptyLaunchCmd, emptyLaunchId),
        ).pipe(Effect.flip);
        expect(emptyLaunchError._tag).toBe("AttachmentClaimError");

        // Reused draft with only thread.metadata.update accepted (message NOT accepted) must fail.
        const draftPartialId = ThreadId.make("thread-launch-draft-partial");
        const draftPartial = makeThread(draftPartialId, now);
        const draftPartialCmd = CommandId.make("launch-draft-partial");
        yield* sink.write({
          events: [threadCreatedEvent("intake:draft-partial:thread", draftPartial, now)],
        });
        yield* sink.commitCommand({
          commandId: draftPartialCmd,
          commandType: "thread.metadata.update",
          threadId: draftPartialId,
          acceptedAt: now,
          effects: [],
          events: [
            {
              id: EventId.make("intake:draft-partial:update"),
              type: "thread.metadata-updated",
              threadId: draftPartialId,
              occurredAt: now,
              payload: draftPartial,
            },
          ],
        });
        const partialError = yield* ThreadMessageIntake.launchThread(
          baseInput(draftPartialCmd, draftPartialId, true),
        ).pipe(Effect.flip);
        expect(partialError._tag).toBe("AttachmentClaimError");

        // Reused draft whose initial message receipt was accepted replays cleanly.
        const draftAcceptedCmd = CommandId.make("launch-draft-accepted");
        yield* sink.commitCommand({
          commandId: ThreadLaunch.initialMessageCommandId(draftAcceptedCmd),
          commandType: "message.dispatch",
          threadId: draftPartialId,
          acceptedAt: now,
          effects: [],
          events: [
            {
              id: EventId.make("intake:draft-accepted:msg"),
              type: "thread.metadata-updated",
              threadId: draftPartialId,
              occurredAt: now,
              payload: draftPartial,
            },
          ],
        });
        const replayedDraft = yield* ThreadMessageIntake.launchThread(
          baseInput(draftAcceptedCmd, draftPartialId, true),
        );
        expect(replayedDraft.resumed).toBe(true);

        const freshTargetId = ThreadId.make("thread-launch-fresh-target");
        const crossThreadError = yield* ThreadMessageIntake.launchThread(
          baseInput(draftAcceptedCmd, freshTargetId),
        ).pipe(Effect.flip);
        expect(crossThreadError._tag).toBe("AttachmentClaimError");

        const wrongTypeCmd = CommandId.make("launch-wrong-msg-type");
        yield* sink.commitCommand({
          commandId: ThreadLaunch.initialMessageCommandId(wrongTypeCmd),
          commandType: "thread.metadata.update",
          threadId: draftPartialId,
          acceptedAt: now,
          effects: [],
          events: [
            {
              id: EventId.make("intake:wrong-msg-type:update"),
              type: "thread.metadata-updated",
              threadId: draftPartialId,
              occurredAt: now,
              payload: draftPartial,
            },
          ],
        });
        const wrongTypeError = yield* ThreadMessageIntake.launchThread(
          baseInput(wrongTypeCmd, draftPartialId, true),
        ).pipe(Effect.flip);
        expect(wrongTypeError._tag).toBe("AttachmentClaimError");

        const nonCreateRunCmd = CommandId.make("launch-non-create-run");
        yield* sink.commitCommand({
          commandId: nonCreateRunCmd,
          commandType: "message.dispatch",
          threadId: draftPartialId,
          acceptedAt: now,
          effects: [],
          events: [
            runEvent(
              "intake:non-create-run:run",
              "run.created",
              makeRun(draftPartialId, RunId.make("run-non-create"), now, {
                userMessageId: MessageId.make("msg-non-create"),
              }),
              now,
            ),
          ],
        });
        const nonCreateRunError = yield* ThreadMessageIntake.launchThread(
          baseInput(nonCreateRunCmd, draftPartialId),
        ).pipe(Effect.flip);
        expect(nonCreateRunError._tag).toBe("AttachmentClaimError");

        expect(launchCalls).toEqual([newCommandId, draftAcceptedCmd]);
      }).pipe(Effect.provide(Layer.merge(baseRuntime, launchLayer)));
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect(
  "launchThread allocates missing threadId and messageId before voice duplex while preserving retries and invalid reuse checks",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const preparedCalls: Array<{ readonly threadId: ThreadId; readonly messageId: MessageId }> =
        [];
      const acceptedCalls: Array<{ readonly threadId: ThreadId; readonly messageId: MessageId }> =
        [];
      const launchedInputs: Array<ThreadLaunch.ThreadLaunchInput> = [];
      let nextLaunchResumed = false;
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "thread-message-intake-voice-launch-ids" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      );
      const voiceLayer = Layer.effect(
        VoiceDuplexService.VoiceDuplexService,
        Effect.map(VoiceDuplexService.VoiceDuplexService, (base) =>
          VoiceDuplexService.VoiceDuplexService.of({
            ...base,
            prepare: (message) => {
              preparedCalls.push({ threadId: message.threadId, messageId: message.messageId });
              return Effect.succeed({
                context: message.context,
                accepted: Effect.sync(() => {
                  acceptedCalls.push({
                    threadId: message.threadId,
                    messageId: message.messageId,
                  });
                }),
              });
            },
          }),
        ),
      ).pipe(Layer.provide(VoiceDuplexTestkit.layerSingleAgent));
      const seedThreadId = ThreadId.make("thread-seed");
      const launchLayer = Layer.effect(
        ThreadLaunch.ThreadLaunchService,
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          return ThreadLaunch.ThreadLaunchService.of({
            launch: (input) => {
              launchedInputs.push(input);
              const threadId = input.threadId ?? seedThreadId;
              return threads.getThreadProjection(seedThreadId).pipe(
                Effect.orDie,
                Effect.map((projection) => ({
                  threadId,
                  projection,
                  resumed: nextLaunchResumed,
                })),
              );
            },
            admitChild: () => Effect.undefined,
            checkWorktreeBase: () => Effect.void,
            isNonGitProject: () => Effect.succeed(false),
            childWorktreeRepositories: () => Effect.undefined,
            resolveClientWorkspaceStrategy: (input) =>
              Effect.succeed(
                input.workspaceStrategy.type === "worktree"
                  ? {
                      ...input.workspaceStrategy,
                      baseRef: input.workspaceStrategy.baseRef ?? "HEAD",
                    }
                  : input.workspaceStrategy,
              ),
            retryPreparation: () => Effect.die("unused"),
            prepareRun: () => Effect.void,
          });
        }),
      ).pipe(Layer.provide(baseRuntime));

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const seedThread = makeThread(seedThreadId, now);
        yield* sink.write({
          events: [threadCreatedEvent("intake:voice-launch:seed", seedThread, now)],
        });
        const makeInput = (
          overrides: Partial<ThreadLaunch.ThreadLaunchInput> & { readonly commandId: CommandId },
        ): ThreadLaunch.ThreadLaunchInput => ({
          projectId: seedThread.projectId,
          title: "Voice launch",
          modelSelection: seedThread.modelSelection,
          runtimeMode: seedThread.runtimeMode,
          interactionMode: seedThread.interactionMode,
          workspaceStrategy: { type: "root" },
          initialMessage: { text: "hello", attachments: [] },
          createdBy: "user",
          creationSource: "web",
          ...overrides,
        });

        // 1. Neither ID supplied -> both allocated before voice duplex and forwarded identically.
        yield* ThreadMessageIntake.launchThread(
          makeInput({ commandId: CommandId.make("cmd-no-ids") }),
        );
        expect(preparedCalls).toHaveLength(1);
        expect(acceptedCalls).toEqual(preparedCalls);
        expect(launchedInputs[0]?.threadId).toBe(preparedCalls[0]?.threadId);
        expect(launchedInputs[0]?.initialMessage?.messageId).toBe(preparedCalls[0]?.messageId);

        // 2. Only threadId omitted -> caller messageId preserved, threadId allocated.
        const fixedMsgId = MessageId.make("msg-fixed");
        yield* ThreadMessageIntake.launchThread(
          makeInput({
            commandId: CommandId.make("cmd-no-thread-id"),
            initialMessage: { messageId: fixedMsgId, text: "hello", attachments: [] },
          }),
        );
        expect(preparedCalls).toHaveLength(2);
        expect(preparedCalls[1]?.messageId).toBe(fixedMsgId);
        expect(launchedInputs[1]?.threadId).toBe(preparedCalls[1]?.threadId);
        expect(launchedInputs[1]?.initialMessage?.messageId).toBe(fixedMsgId);

        // 3. Only messageId omitted -> caller threadId preserved, messageId allocated.
        const fixedThreadId = ThreadId.make("thread-fixed");
        yield* ThreadMessageIntake.launchThread(
          makeInput({ commandId: CommandId.make("cmd-no-msg-id"), threadId: fixedThreadId }),
        );
        expect(preparedCalls).toHaveLength(3);
        expect(preparedCalls[2]?.threadId).toBe(fixedThreadId);
        expect(launchedInputs[2]?.threadId).toBe(fixedThreadId);
        expect(launchedInputs[2]?.initialMessage?.messageId).toBe(preparedCalls[2]?.messageId);

        // 4. Retry of an accepted thread.create with omitted threadId leaves threadId undefined for receipt recovery.
        const acceptedCmdId = CommandId.make("cmd-retry-accepted");
        const acceptedThreadId = ThreadId.make("thread-already-accepted");
        yield* sink.commitCommand({
          commandId: acceptedCmdId,
          commandType: "thread.create",
          threadId: acceptedThreadId,
          acceptedAt: now,
          effects: [],
          events: [
            threadCreatedEvent("intake:voice-retry:thread", makeThread(acceptedThreadId, now), now),
          ],
        });
        yield* ThreadMessageIntake.launchThread(makeInput({ commandId: acceptedCmdId }));
        expect(preparedCalls).toHaveLength(3);
        expect(launchedInputs[3]?.threadId).toBeUndefined();

        // 5. Invalid reuseExistingThread without threadId leaves threadId undefined for launch validation.
        yield* ThreadMessageIntake.launchThread(
          makeInput({
            commandId: CommandId.make("cmd-invalid-reuse"),
            reuseExistingThread: true,
          }),
        );
        expect(preparedCalls).toHaveLength(3);
        expect(launchedInputs[4]?.threadId).toBeUndefined();

        // 6. Overlapping retry that resumes an already-committed launch must not run voice accepted.
        nextLaunchResumed = true;
        yield* ThreadMessageIntake.launchThread(
          makeInput({
            commandId: CommandId.make("cmd-overlapping-retry"),
            threadId: fixedThreadId,
          }),
        );
        expect(preparedCalls).toHaveLength(4);
        expect(acceptedCalls).toHaveLength(3);
      }).pipe(Effect.provide(Layer.mergeAll(baseRuntime, launchLayer, voiceLayer)));
    }).pipe(Effect.provide(layerIntakeTest)),
);
