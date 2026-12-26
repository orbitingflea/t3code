import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EventId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

export const at = (iso: string) => DateTime.makeUnsafe(iso);
export const PRUNE_TEST_OLD = "2026-10-20T12:00:00.000Z";
export const PRUNE_TEST_PROVIDER = ProviderInstanceId.make("codex");

type PruneTestLineage = OrchestrationV2AppThread["lineage"];

export const rootLineage = (id: string): PruneTestLineage => ({
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: ThreadId.make(id),
});

export const childLineage = (
  parent: string,
  relationship: "subagent" | "fork",
  options?: { readonly root?: string; readonly sideChat?: boolean },
): PruneTestLineage => ({
  parentThreadId: ThreadId.make(parent),
  relationshipToParent: relationship,
  rootThreadId: ThreadId.make(options?.root ?? parent),
  ...(options?.sideChat ? { sideChat: true } : {}),
});

export const makePruneBaseLayer = () =>
  EventSink.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
      ),
    ),
  );

export function makePruneMessageEvent(
  id: string,
  ordinal: number,
  time: string,
  text = `reply ${ordinal}`,
): OrchestrationV2DomainEvent {
  const threadId = ThreadId.make(id);
  return {
    type: "message.updated",
    id: EventId.make(`event:${id}:message:${ordinal}`),
    threadId,
    providerInstanceId: PRUNE_TEST_PROVIDER,
    occurredAt: at(time),
    payload: {
      createdBy: "agent",
      creationSource: "provider",
      id: MessageId.make(`message:${id}:${ordinal}`),
      threadId,
      runId: null,
      nodeId: null,
      role: "assistant",
      text,
      attachments: [],
      streaming: false,
      createdAt: at(time),
      updatedAt: at(time),
    },
  };
}

export interface PruneThreadEventsOptions {
  readonly lineage?: PruneTestLineage;
  readonly creationSource?: OrchestrationV2AppThread["creationSource"];
  readonly projectId?: string;
  readonly title?: string;
  readonly createdAt?: string;
  readonly lastActivity?: string;
  readonly runStatus?: OrchestrationV2Run["status"];
  readonly deletedAt?: string | null;
  readonly archivedAt?: string | null;
  readonly forkedFrom?: OrchestrationV2AppThread["forkedFrom"];
  readonly threadOverrides?: Partial<OrchestrationV2AppThread>;
}

export function makePruneThreadEvents(
  id: string,
  options: PruneThreadEventsOptions = {},
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const threadId = ThreadId.make(id);
  const created = at(options.createdAt ?? PRUNE_TEST_OLD);
  const runId = RunId.make(`run:${id}`);
  const lineage = options.lineage ?? rootLineage(id);
  const runStatus = options.runStatus ?? "completed";
  return [
    {
      type: "thread.created",
      id: EventId.make(`event:${id}:created`),
      threadId,
      occurredAt: created,
      payload: {
        createdBy: lineage.parentThreadId === null ? "user" : "agent",
        creationSource: options.creationSource ?? "web",
        id: threadId,
        projectId: ProjectId.make(options.projectId ?? "project:prune"),
        title: options.title ?? id,
        providerInstanceId: PRUNE_TEST_PROVIDER,
        modelSelection: { instanceId: PRUNE_TEST_PROVIDER, model: "gpt-6.1" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage,
        forkedFrom: options.forkedFrom ?? null,
        createdAt: created,
        updatedAt: created,
        archivedAt: options.archivedAt == null ? null : at(options.archivedAt),
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: options.deletedAt == null ? null : at(options.deletedAt),
        ...options.threadOverrides,
      },
    },
    {
      type: "run.created",
      id: EventId.make(`event:${id}:run`),
      threadId,
      runId,
      occurredAt: created,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: PRUNE_TEST_PROVIDER,
        modelSelection: { instanceId: PRUNE_TEST_PROVIDER, model: "gpt-6.1" },
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${id}:1`),
        rootNodeId: null,
        activeAttemptId: null,
        status: runStatus,
        queuePosition: null,
        requestedAt: created,
        startedAt: created,
        completedAt: runStatus === "running" ? null : created,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    makePruneMessageEvent(id, 1, options.lastActivity ?? PRUNE_TEST_OLD),
  ];
}
