import { CommandId, MessageId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SUBSCRIPTION_IDLE_MINUTES,
  DEFAULT_SUBSCRIPTION_TURNS,
  FAST_VOICE_RUNNER_NAME,
  isRunnerSubscribed,
  LogicalRunnerId,
  type LogicalSessionRunner,
  PRIMARY_RUNNER_ID,
  PRIMARY_RUNNER_NAME,
} from "@t3tools/contracts/fork/logicalSession";
import { silentTriggerMessageId } from "@t3tools/contracts/fork/threadSendOptions";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isDelegatedAppThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { extractLiveVoiceContext } from "@t3tools/shared/fork/liveVoicePrompt";
import { formatRunnerPost } from "@t3tools/shared/fork/logicalTurnPrompt";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { modelSelectionCommandType } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import type { StartedModes } from "../../mcp/McpToolAccess.ts";
import { isProviderCommand } from "../../orchestration-v2/runOutput.ts";
import type * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import type * as ServerSettings from "../../serverSettings.ts";
import { relayedVoiceContext } from "../voiceDuplex/voiceDuplexContext.ts";
import { relayedMessageIdOf, RUNNER_POST_MESSAGE_ID_PREFIX } from "./logicalRunnerMessages.ts";
import type { LogicalSessionStore, RunnerPost } from "./LogicalSessionStore.ts";

const BOARD_POSTS = 30;

export class LogicalRunnerError extends Schema.TaggedError<LogicalRunnerError>()(
  "LogicalRunnerError",
  {
    message: Schema.String,
    /** Whether the caller can fix it by asking for something else. */
    refused: Schema.Boolean,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const refuse = (message: string) => new LogicalRunnerError({ message, refused: true });
const failed = (message: string) => (cause: unknown) =>
  new LogicalRunnerError({ message, refused: false, cause });
const unreadable = failed("Could not read this chat's runners. Nothing changed.");

interface Caller {
  readonly callerThreadId: ThreadId;
}

interface CreateInput extends Caller {
  readonly name: string;
  readonly task: string;
  readonly projectId?: ProjectId | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly receivesUserMessages?: boolean | undefined;
  readonly canManageRunners?: boolean | undefined;
  readonly modes: Pick<StartedModes, "runtimeMode" | "interactionMode">;
}

interface UpdateInput extends Caller {
  readonly name?: string | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly subscribed?: boolean | undefined;
  readonly turns?: number | undefined;
  readonly idleMinutes?: number | undefined;
}

interface BoardRunner {
  readonly name: string;
  readonly running: boolean;
  readonly receivesUserMessages: boolean;
  readonly subscribedUntilTurn?: number;
  readonly subscribedUntilAt?: string;
  readonly canManageRunners: boolean;
  readonly model?: string;
  readonly task?: string;
}

/**
 * The agents that share one chat: who they are, how they wake each other, and how the user's
 * messages reach those that listen to them.
 */
export const makeLogicalRunners = Effect.fn("LogicalRunners.make")(function* ({
  store,
  threads,
  settings,
  random,
}: {
  readonly store: LogicalSessionStore;
  readonly threads: Pick<
    ThreadManagementService.ThreadManagementService["Service"],
    "dispatch" | "getThreadShell" | "getMessagesById"
  >;
  readonly settings: Pick<ServerSettings.ServerSettingsService["Service"], "getSettings">;
  readonly random: SecureRandom.SecureRandom["Service"];
}) {
  /** One chat's runner list changes one call at a time, so two calls cannot take one name. */
  const roster = yield* KeyedLock.make<ThreadId>();
  const relays = yield* KeyedLock.makeRunner<ThreadId>();

  const requireRunner = Effect.fn("LogicalRunners.requireRunner")(function* (
    callerThreadId: ThreadId,
  ) {
    const runner = yield* store
      .resolveRunnerByPhysicalThread(callerThreadId)
      .pipe(Effect.mapError(unreadable));
    if (runner === undefined || runner.role === "fast" || runner.status === "removed") {
      return yield* refuse("You are not a runner of any chat.");
    }
    const generation = yield* store
      .ensureGeneration(runner.threadId)
      .pipe(Effect.mapError(unreadable));
    if (runner.status !== "active" || runner.generation < generation) {
      return yield* refuse("This chat was stopped or rolled back. Nothing changed.");
    }
    return runner;
  });

  /** The first runner a thread's agent creates makes that agent a runner too. */
  const requireManager = Effect.fn("LogicalRunners.requireManager")(function* (
    callerThreadId: ThreadId,
  ) {
    const registered = yield* store
      .resolveRunnerByPhysicalThread(callerThreadId)
      .pipe(Effect.mapError(unreadable));
    if (registered === undefined) {
      const thread = yield* threads
        .getThreadShell(callerThreadId)
        .pipe(Effect.mapError(unreadable));
      if (thread === null || thread.lineage.sideChat === true || isDelegatedAppThread(thread)) {
        return yield* refuse("Only a chat of its own can have runners.");
      }
      return yield* store
        .activateRunner({
          threadId: callerThreadId,
          runnerId: PRIMARY_RUNNER_ID,
          role: "primary",
          physicalThreadId: callerThreadId,
        })
        .pipe(Effect.mapError(unreadable));
    }
    const runner = yield* requireRunner(callerThreadId);
    return runner.canManageRunners
      ? runner
      : yield* refuse(`Only a runner that may manage runners can do this. Ask \`main\`.`);
  });

  /** Checks the caller once more when its turn comes, as it may have been stopped or removed. */
  const asManager = <A>(
    callerThreadId: ThreadId,
    change: (caller: LogicalSessionRunner) => Effect.Effect<A, LogicalRunnerError>,
  ) =>
    Effect.flatMap(requireManager(callerThreadId), ({ threadId }) =>
      roster.withLock(threadId, Effect.flatMap(requireManager(callerThreadId), change)),
    );

  const dispatchTo = Effect.fn("LogicalRunners.dispatchTo")(function* (
    type: "thread.stop" | "thread.archive" | "thread.delete",
    physicalThreadId: ThreadId,
  ) {
    yield* threads.dispatch({
      type,
      commandId: CommandId.make(`logical-remove:${yield* random.uuidV4()}`),
      threadId: physicalThreadId,
    });
  });

  const requireProviderEnabledForProject = Effect.fn("LogicalRunners.requireProviderEnabled")(
    function* (projectId: ProjectId, instanceId: ProviderInstanceId) {
      const current = yield* settings.getSettings.pipe(Effect.mapError(unreadable));
      if (!resolveProjectProviderInstanceEnabled(current, projectId, instanceId)) {
        return yield* refuse(`Provider \`${instanceId}\` is disabled for this project.`);
      }
    },
  );

  const create = Effect.fn("LogicalRunners.create")(function* (input: CreateInput) {
    const { name, task, modes } = input;
    return yield* asManager(input.callerThreadId, ({ threadId, generation }) =>
      Effect.gen(function* () {
        const workers = yield* store.listWorkers(threadId).pipe(Effect.mapError(unreadable));
        if (
          name === PRIMARY_RUNNER_NAME ||
          name === FAST_VOICE_RUNNER_NAME ||
          workers.some((worker) => worker.name === name)
        ) {
          return yield* refuse(`This chat already has a runner named \`${name}\`.`);
        }
        const main = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unreadable));
        if (main === null || main.deletedAt !== null) {
          return yield* refuse("This chat no longer exists.");
        }
        const projectId = input.projectId ?? main.projectId;
        if (input.modelSelection !== undefined) {
          yield* requireProviderEnabledForProject(projectId, input.modelSelection.instanceId);
        }
        const sharesWorkspace = input.projectId === undefined || input.projectId === main.projectId;
        const id = yield* random.uuidV4();
        const physicalThreadId = ThreadId.make(`logical-runner:${id}`);
        const runnerId = LogicalRunnerId.make(id);
        const receivesUserMessages = input.receivesUserMessages ?? false;
        const couldNotStart = failed(`Could not start the runner \`${name}\`.`);
        const stillGoing = store.ensureGeneration(threadId).pipe(
          Effect.mapError(unreadable),
          Effect.filterOrFail(
            (current) => current === generation,
            () => refuse(`This chat was stopped or rolled back. \`${name}\` was not added.`),
          ),
        );

        yield* threads
          .dispatch({
            type: "thread.create",
            commandId: CommandId.make(`logical-runner-create:${id}`),
            threadId: physicalThreadId,
            projectId: input.projectId ?? main.projectId,
            title: `${main.title} · ${name}`,
            modelSelection: input.modelSelection ?? main.modelSelection,
            runtimeMode: modes.runtimeMode,
            interactionMode: modes.interactionMode,
            branch: sharesWorkspace ? main.branch : null,
            worktreePath: sharesWorkspace ? main.worktreePath : null,
            hidden: true,
            launchedFrom: { threadId },
            ...(main.toolOverrides == null ? {} : { toolOverrides: main.toolOverrides }),
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(Effect.mapError(couldNotStart));
        yield* store
          .addWorker({
            threadId,
            runnerId,
            physicalThreadId,
            name,
            task,
            receivesUserMessages,
            canManageRunners: input.canManageRunners ?? receivesUserMessages,
          })
          .pipe(
            Effect.mapError(couldNotStart),
            Effect.andThen(stillGoing),
            Effect.andThen(
              threads
                .dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(`logical-runner-start:${id}`),
                  threadId: physicalThreadId,
                  messageId: MessageId.make(`logical-runner-start:${id}`),
                  text: task,
                  attachments: [],
                  deliveryIntent: "auto",
                  dispatchMode: { type: "start_immediately" },
                  createdBy: "agent",
                  creationSource: "mcp",
                })
                .pipe(Effect.mapError(couldNotStart)),
            ),
            // A stop that came before the runner had a turn found nothing to stop.
            Effect.andThen(stillGoing),
            Effect.tapError(() =>
              store
                .removeWorker(threadId, runnerId)
                .pipe(
                  Effect.ignore({ log: "Warn" }),
                  Effect.andThen(dispatchTo("thread.stop", physicalThreadId)),
                  Effect.ignore({ log: "Warn" }),
                  Effect.andThen(dispatchTo("thread.delete", physicalThreadId)),
                  Effect.ignore({ log: "Warn" }),
                ),
            ),
          );
        return { name, threadId: physicalThreadId };
      }),
    );
  });

  const remove = Effect.fn("LogicalRunners.remove")(function* (
    input: Caller & { readonly name: string },
  ) {
    return yield* asManager(input.callerThreadId, (caller) =>
      Effect.gen(function* () {
        const workers = yield* store.listWorkers(caller.threadId).pipe(Effect.mapError(unreadable));
        const target = workers.find((worker) => worker.name === input.name);
        if (target === undefined) return yield* unknownRunners([input.name], workers);
        if (target.runnerId === caller.runnerId) {
          return yield* refuse("A runner cannot remove itself. Ask another runner.");
        }
        // Archiving stops the runner, and is refused while tasks it delegated still run.
        yield* dispatchTo("thread.archive", target.physicalThreadId).pipe(
          Effect.mapError(
            failed(
              `Could not remove \`${input.name}\`. If it has delegated tasks running, mention it to cancel them first.`,
            ),
          ),
        );
        yield* store
          .removeWorker(caller.threadId, target.runnerId)
          .pipe(Effect.mapError(failed(`Could not remove \`${input.name}\`.`)));
      }),
    );
  });

  const unknownRunners = (
    names: ReadonlyArray<string>,
    workers: ReadonlyArray<LogicalSessionRunner>,
  ) =>
    refuse(
      `No runner is named ${names.map((name) => `\`${name}\``).join(", ")}. Runners: ${[
        PRIMARY_RUNNER_NAME,
        ...workers.map(({ name }) => name),
      ].join(", ")}.`,
    );

  /** Puts a post on the board and wakes whom it mentions. Returns those it could not wake. */
  const publish = Effect.fn("LogicalRunners.publish")(function* (input: {
    readonly author: LogicalSessionRunner;
    readonly text: string;
    readonly targets: ReadonlyArray<
      Pick<LogicalSessionRunner, "name" | "runnerId" | "physicalThreadId">
    >;
  }) {
    const { author, text, targets } = input;
    const seq = yield* store
      .addPost({
        threadId: author.threadId,
        authorName: author.name,
        text,
        mentions: targets.map(({ name }) => name),
      })
      .pipe(Effect.mapError(failed("Could not save the post. Nobody was told.")));
    const unreached: Array<string> = [];
    for (const target of targets) {
      const id = MessageId.make(`${RUNNER_POST_MESSAGE_ID_PREFIX}${seq}:${target.runnerId}`);
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId: target.physicalThreadId,
          // The board is not part of what the user reads in the main thread.
          messageId: target.runnerId === PRIMARY_RUNNER_ID ? silentTriggerMessageId(id) : id,
          text: formatRunnerPost(author.name, text),
          attachments: [],
          deliveryIntent: "auto",
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not wake a runner", {
              threadId: target.physicalThreadId,
              cause,
            }).pipe(Effect.andThen(Effect.sync(() => unreached.push(target.name)))),
          ),
        );
    }
    return unreached;
  });

  const mainRunnerOf = (threadId: ThreadId) => ({
    name: PRIMARY_RUNNER_NAME,
    runnerId: PRIMARY_RUNNER_ID,
    physicalThreadId: threadId,
  });

  const post = Effect.fn("LogicalRunners.post")(function* (
    input: Caller & { readonly text: string; readonly mentions: ReadonlyArray<string> },
  ) {
    const author = yield* requireRunner(input.callerThreadId);
    const workers = yield* store.listWorkers(author.threadId).pipe(Effect.mapError(unreadable));
    const known = [mainRunnerOf(author.threadId), ...workers];
    const names = [...new Set(input.mentions)].filter((name) => name !== author.name);
    const unknown = names.filter((name) => !known.some((runner) => runner.name === name));
    if (unknown.length > 0) return yield* unknownRunners(unknown, workers);
    return {
      unreached: yield* publish({
        author,
        text: input.text,
        targets: known.filter(({ name }) => names.includes(name)),
      }),
    };
  });

  const update = Effect.fn("LogicalRunners.update")(function* (input: UpdateInput) {
    if (input.modelSelection === undefined && input.subscribed === undefined) {
      return yield* refuse("Provide at least one of `modelSelection` or `subscribed`.");
    }
    if (
      (input.turns !== undefined || input.idleMinutes !== undefined) &&
      input.subscribed !== true
    ) {
      return yield* refuse("`turns` and `idleMinutes` apply only when `subscribed` is true.");
    }
    const initial = yield* requireRunner(input.callerThreadId);
    return yield* roster.withLock(
      initial.threadId,
      Effect.gen(function* () {
        const caller = yield* requireRunner(input.callerThreadId);
        let target: Pick<LogicalSessionRunner, "name" | "runnerId" | "physicalThreadId">;
        if (input.name === undefined) {
          target = caller;
        } else {
          const targetName = input.name.toLowerCase();
          if (targetName !== caller.name && !caller.canManageRunners) {
            return yield* refuse(
              "Only a runner that may manage runners can update another runner.",
            );
          }
          const workers = yield* store
            .listWorkers(caller.threadId)
            .pipe(Effect.mapError(unreadable));
          const found =
            targetName === PRIMARY_RUNNER_NAME
              ? mainRunnerOf(caller.threadId)
              : workers.find((worker) => worker.name === targetName);
          if (found === undefined) return yield* unknownRunners([targetName], workers);
          target = found;
        }

        if (input.subscribed === false && target.runnerId === PRIMARY_RUNNER_ID) {
          return yield* refuse("Cannot unsubscribe `main` while it is the chat's direct receiver.");
        }

        const shell = yield* threads
          .getThreadShell(target.physicalThreadId)
          .pipe(Effect.mapError(unreadable));
        if (shell === null || shell.deletedAt !== null) {
          return yield* refuse(`Runner \`${target.name}\` no longer exists.`);
        }

        const modelChange = input.modelSelection;
        let modelCommandType: ReturnType<typeof modelSelectionCommandType> | undefined;
        if (modelChange !== undefined) {
          yield* requireProviderEnabledForProject(shell.projectId, modelChange.instanceId);
          modelCommandType = modelSelectionCommandType(shell.providerInstanceId, modelChange);
          if (modelCommandType === "provider.switch" && shell.activeRunId !== null) {
            return yield* refuse(
              `Cannot switch \`${target.name}\` to another provider while it is running. Wait until it is idle.`,
            );
          }
        }

        const changes: Array<string> = [];
        if (modelChange !== undefined && modelCommandType !== undefined) {
          yield* threads
            .dispatch({
              type: modelCommandType,
              commandId: CommandId.make(`logical-runner-model:${yield* random.uuidV4()}`),
              threadId: target.physicalThreadId,
              modelSelection: modelChange,
            })
            .pipe(Effect.mapError(failed(`Could not change the model for \`${target.name}\`.`)));
          const timing = shell.activeRunId !== null ? " (takes effect on the next turn)" : "";
          changes.push(`model set to \`${modelChange.model}\`${timing}`);
        }

        if (input.subscribed !== undefined) {
          if (target.runnerId === PRIMARY_RUNNER_ID) {
            changes.push("already subscribed to direct user messages");
          } else {
            const lease = yield* store
              .setWorkerSubscription({
                threadId: caller.threadId,
                runnerId: target.runnerId,
                subscribed: input.subscribed,
                turns: input.turns,
                idleMinutes: input.idleMinutes,
              })
              .pipe(
                Effect.mapError(
                  failed(`Could not update the subscription for \`${target.name}\`.`),
                ),
              );
            if (!lease.subscribed) {
              changes.push("unsubscribed from direct user messages");
            } else {
              const turns = input.turns ?? DEFAULT_SUBSCRIPTION_TURNS;
              const idleMinutes = input.idleMinutes ?? DEFAULT_SUBSCRIPTION_IDLE_MINUTES;
              changes.push(
                `subscribed to direct user messages for up to ${turns} complete user turn${turns === 1 ? "" : "s"} or ${idleMinutes} minute${idleMinutes === 1 ? "" : "s"} idle`,
              );
            }
          }
        }

        return {
          name: target.name,
          message: `Updated \`${target.name}\`: ${changes.join("; ")}.`,
        };
      }),
    );
  });

  const board = Effect.fn("LogicalRunners.board")(function* ({ callerThreadId }: Caller) {
    const runner = yield* store.resolveRunnerByPhysicalThread(callerThreadId);
    if (runner === undefined || runner.status === "removed") return { runners: [], posts: [] };
    const [workers, userTurnCount, nowDate] = yield* Effect.all([
      store.listWorkers(runner.threadId),
      store.getUserTurnCount(runner.threadId),
      DateTime.now,
    ]);
    const nowMs = DateTime.toEpochMillis(nowDate);
    const main = {
      ...mainRunnerOf(runner.threadId),
      role: "primary" as const,
      status: "active" as const,
      receivesUserMessages: true,
      subscribedUntilTurn: null,
      subscribedUntilAt: null,
      canManageRunners: true,
      task: null,
    };
    const runners = yield* Effect.forEach([main, ...workers], (entry) => {
      const subscribed = isRunnerSubscribed(entry, userTurnCount, nowMs);
      return Effect.map(threads.getThreadShell(entry.physicalThreadId), (thread): BoardRunner => ({
        name: entry.name,
        running: thread?.activeRunId != null,
        receivesUserMessages: subscribed,
        ...(subscribed && entry.subscribedUntilTurn !== null
          ? { subscribedUntilTurn: entry.subscribedUntilTurn }
          : {}),
        ...(subscribed && entry.subscribedUntilAt !== null
          ? { subscribedUntilAt: entry.subscribedUntilAt }
          : {}),
        canManageRunners: entry.canManageRunners,
        ...(thread?.modelSelection.model === undefined
          ? {}
          : { model: thread.modelSelection.model }),
        ...(entry.task === null ? {} : { task: entry.task }),
      }));
    });
    const posts: ReadonlyArray<RunnerPost> = yield* store.recentPosts(runner.threadId, BOARD_POSTS);
    return { runners, posts };
  }, Effect.mapError(unreadable));

  /** Sends what the user wrote in the main thread to each other runner that listens to the user. */
  const relayUserMessage = Effect.fn("LogicalRunners.relayUserMessage")(function* (
    threadId: ThreadId,
    item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>,
  ) {
    if (item.createdBy !== "user" || item.steerDropped === true || item.status === "cancelled") {
      return;
    }
    if (isProviderCommand(item)) return;
    const workers = yield* store.listWorkers(threadId);
    if (workers.length === 0) return;
    const message = (yield* threads.getMessagesById(threadId, [item.messageId])).get(
      item.messageId,
    );
    if (message === undefined) return;
    const isPreliminary = extractLiveVoiceContext(message.context)?.chunkRole === "preliminary";
    const userTurnCount = isPreliminary
      ? yield* store.getUserTurnCount(threadId)
      : yield* store.recordUserTurn(threadId, item.ordinal);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const listeners = workers.filter((worker) => isRunnerSubscribed(worker, userTurnCount, nowMs));
    if (listeners.length === 0) return;
    const expectedGeneration = yield* store.ensureGeneration(threadId);
    const sentAt = DateTime.formatIso(message.createdAt);
    const context = relayedVoiceContext(message.context);
    for (const runner of listeners) {
      // A runner reads older messages as part of the chat it joins.
      if (sentAt < runner.caughtUpFrom) continue;
      const messageId = relayedMessageIdOf(runner.runnerId, item.messageId);
      yield* relays.run(
        runner.physicalThreadId,
        Effect.gen(function* () {
          if ((yield* store.ensureGeneration(threadId)) !== expectedGeneration) return;
          const current = yield* store.getRunner(threadId, runner.runnerId);
          if (current === undefined || current.status === "removed") return;
          if (yield* store.messageExists(messageId)) return;
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(messageId),
            threadId: runner.physicalThreadId,
            messageId,
            text: message.text,
            attachments: message.attachments,
            ...(context === undefined ? {} : { context }),
            deliveryIntent: "auto",
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: message.creationSource,
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not pass the user's message to a runner", {
              threadId: runner.physicalThreadId,
              cause,
            }),
          ),
        ),
      );
    }
  });

  /** A runner whose turn fails cannot say so itself, and nobody watches its thread. */
  const announceFailure = Effect.fn("LogicalRunners.announceFailure")(function* (
    physicalThreadId: ThreadId,
  ) {
    const runner = yield* store.resolveRunnerByPhysicalThread(physicalThreadId);
    if (runner?.role !== "worker" || runner.status !== "active") return;
    yield* publish({
      author: runner,
      text: "This runner's turn failed, so its work may be unfinished. Mention it to make it continue.",
      targets: [mainRunnerOf(runner.threadId)],
    });
  });

  return {
    tools: { create, update, remove, post, board },
    relayUserMessage,
    announceFailure,
  };
});

export type LogicalRunners = Effect.Success<ReturnType<typeof makeLogicalRunners>>;
