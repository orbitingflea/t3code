import {
  CommandId,
  MessageId,
  type ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { type VoiceDuplexUpdate, voiceFastThreadIdOf } from "@t3tools/contracts/fork/voiceDuplex";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { stripAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { extractLiveVoiceContext } from "@t3tools/shared/fork/liveVoicePrompt";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { spokenMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { turnItemsSinceContextBoundary } from "../../orchestration-v2/contextBoundary.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { encodedLength, heardOf } from "./voiceDuplexContext.ts";

const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const COMPACT_EVERY_SECONDS = 180;
const COMPACT_TIMEOUT_MS = 300_000;
// The new message's own updates share its context record, which is dropped whole when too long.
const MAX_REPLACED_ENCODED_CHARS = 30_000;

interface Compaction {
  /** The first run of the session it summarizes, and the last run it covers. */
  readonly boundary: number;
  readonly through: number;
  /** Speech in that session when it began. */
  readonly seconds: number;
  summary?: string | undefined;
}

interface FastThread {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}

const attachmentsOf = (items: ReadonlyArray<OrchestrationV2TurnItem>) => [
  ...new Map(
    items.flatMap((item) =>
      item.type === "user_message"
        ? item.attachments.map((attachment) => [attachment.id, attachment] as const)
        : [],
    ),
  ).values(),
];

const speechSeconds = (attachments: ReadonlyArray<ChatAttachment>) =>
  attachments.reduce((seconds, attachment) => seconds + (voiceMessageDuration(attachment) ?? 0), 0);

const endsMidUtterance = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
  const last = items.findLast(
    (item) => item.type === "user_message" && item.createdBy !== "system",
  );
  return (
    last?.type === "user_message" &&
    extractLiveVoiceContext(last.context)?.chunkRole === "preliminary"
  );
};

/** What the agent was told, heard, and said, in the words its later messages use for the same. */
function retell(items: ReadonlyArray<OrchestrationV2TurnItem>): ReadonlyArray<VoiceDuplexUpdate> {
  return items.flatMap((item): ReadonlyArray<VoiceDuplexUpdate> => {
    if (item.type === "user_message") {
      const names = item.attachments.map(({ name }) => name).join(", ");
      const text = [stripAttachmentOnlyBootstrapPrompt(item.text), names && `Attached: ${names}`]
        .filter(Boolean)
        .join("\n");
      return [
        ...(extractLiveVoiceContext(item.context)?.duplex?.updates ?? []),
        ...(item.createdBy === "user" ? [{ kind: "user" as const, text }] : []),
      ];
    }
    const spoken = item.type === "dynamic_tool" ? spokenMessageFromToolItem(item) : undefined;
    if (spoken === undefined) return [];
    const heard = heardOf(spoken);
    return [{ kind: "speech", text: spoken.text, ...(heard === undefined ? {} : { heard }) }];
  });
}

/**
 * Antigravity sends every recording of a session to the model again on each turn, and its own
 * compaction keeps them. So a copy of the fast agent's session is compacted while the agent goes
 * on talking, and a new session then starts from that summary and what was said since.
 */
export const makeVoiceFastCompaction = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  // Lost on restart, after which the next completed run starts one again.
  const compactions = new Map<ThreadId, Compaction>();

  const summarize = Effect.fn("VoiceFastCompaction.summarize")(function* (
    { projectId, threadId: sourceThreadId }: FastThread,
    run: OrchestrationV2Run,
  ) {
    const id = `voice-fast-compaction:${yield* random.uuidV4()}`;
    const threadId = voiceFastThreadIdOf(ThreadId.make(id));
    const bySystem = { createdBy: "system", creationSource: "server" } as const;
    return yield* Effect.acquireUseRelease(
      threads.dispatch({
        type: "thread.fork",
        commandId: CommandId.make(`${id}:fork`),
        sourceThreadId,
        targetThreadId: threadId,
        sourcePoint: { type: "run", runId: run.id },
        ...bySystem,
      }),
      () =>
        Effect.gen(function* () {
          yield* threads.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${id}:compact`),
            threadId,
            messageId: MessageId.make(id),
            text: "/compact",
            attachments: [],
            modelSelection: run.modelSelection,
            dispatchMode: { type: "start_immediately" },
            ...bySystem,
          });
          yield* threads.waitForThread({ projectId, threadId, timeoutMs: COMPACT_TIMEOUT_MS });
          const { providerThreads, turnItems } = yield* threads.getProjectThreadRecords(
            { projectId, threadId },
            ["providerThreads", "turnItems"],
            { turnItemTypes: ["compaction"] },
          );
          // Only a native copy heard the recordings; any other fork starts from written text.
          if (!providerThreads.some(({ forkedFrom }) => forkedFrom !== null)) return undefined;
          return turnItems.flatMap((item) =>
            item.type === "compaction" && item.status === "completed" ? [item.summary] : [],
          )[0];
        }),
      () =>
        threads
          .dispatch({ type: "thread.delete", commandId: CommandId.make(`${id}:delete`), threadId })
          .pipe(Effect.ignore({ log: "Warn" })),
    );
  });

  /** Starts a compaction once the session has gained enough speech since the last one. */
  const afterRun = Effect.fn("VoiceFastCompaction.afterRun")(function* ({
    run,
    ...thread
  }: FastThread & { readonly run: OrchestrationV2Run }) {
    const { providerThreads, runs, turnItems } = yield* threads.getProjectThreadRecords(
      thread,
      ["providerThreads", "runs", "turnItems"],
      { turnItemTypes: ["user_message"] },
    );
    const provider = providerThreads.find(({ id }) => id === run.providerThreadId);
    if (provider?.driver !== ANTIGRAVITY || runs.at(-1)?.id !== run.id) return;
    const session = turnItemsSinceContextBoundary({ runs, turnItems });
    const { boundary } = session;
    // The user is still speaking, and the rest must reach the session that heard the beginning.
    if (endsMidUtterance(session.turnItems)) return;
    const seconds = speechSeconds(attachmentsOf(session.turnItems));
    const last = compactions.get(thread.threadId);
    if (seconds - (last?.boundary === boundary ? last.seconds : 0) < COMPACT_EVERY_SECONDS) return;
    const compaction: Compaction = { boundary, through: run.ordinal, seconds };
    compactions.set(thread.threadId, compaction);
    compaction.summary = yield* summarize(thread, run);
  });

  /**
   * What a new session needs to replace the current one, once its summary is ready. Undefined
   * while the agent is busy: the user's words must cut a running turn off, which a new session
   * cannot, and the orchestrator refuses to replace a session that has background work.
   */
  const replacedSession = Effect.fn("VoiceFastCompaction.replacedSession")(function* (
    thread: FastThread,
  ) {
    const compaction = compactions.get(thread.threadId);
    if (compaction?.summary === undefined) return undefined;
    const { providerThreads, runs, turnItems } = yield* threads.getProjectThreadRecords(
      thread,
      ["providerThreads", "runs", "turnItems"],
      { turnItemTypes: ["user_message", "dynamic_tool"] },
    );
    if (
      runs.some((run) => run.status === "queued" || ThreadManagementService.isActiveRun(run)) ||
      providerThreads.some(({ pendingBackgroundTasks }) => pendingBackgroundTasks?.length)
    ) {
      return undefined;
    }
    const session = turnItemsSinceContextBoundary({ runs, turnItems });
    const swapped = session.boundary !== compaction.boundary;
    const first = runs.find(({ ordinal }) => ordinal === session.boundary);
    if (swapped && first?.status !== "failed") {
      compactions.delete(thread.threadId);
      return undefined;
    }
    const covered = new Set<RunId | null>(
      runs.filter(({ ordinal }) => ordinal <= compaction.through).map(({ id }) => id),
    );
    const since = session.turnItems.filter(({ runId }) => !covered.has(runId));
    // The message that began a failed session repeats the summary and all that followed it.
    const told = retell(since).filter(({ kind }) => kind !== "summary");
    const summary: VoiceDuplexUpdate = { kind: "summary", text: compaction.summary };
    let length = encodedLength([summary]);
    const tooOld = told.findLastIndex((update) => {
      length += encodedLength([update]);
      return length > MAX_REPLACED_ENCODED_CHARS;
    });
    // The old session still knows it all, unlike one that failed.
    if (tooOld !== -1 && !swapped) return undefined;
    return { updates: [summary, ...told.slice(tooOld + 1)], attachments: attachmentsOf(since) };
  });

  const clear = (threadId: ThreadId) => {
    compactions.delete(threadId);
  };

  return { afterRun, replacedSession, clear };
});
