import { ProjectId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpThreadDetail,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";

export const SESSION_VIEW_TEST_NOW = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");
export const SESSION_VIEW_TEST_INSTANCE_ID = ProviderInstanceId.make("codex");
const SESSION_VIEW_TEST_MODEL_SELECTION = {
  instanceId: SESSION_VIEW_TEST_INSTANCE_ID,
  model: "gpt-5.4",
};

export const makeSessionViewAppThread = (input: {
  readonly id: ThreadId;
  readonly projectId?: ProjectId;
  readonly tags?: ReadonlyArray<string>;
  readonly parentThreadId?: ThreadId | null;
  readonly relationshipToParent?: "fork" | "subagent" | null;
  readonly rootThreadId?: ThreadId;
  readonly createdBy?: "user" | "agent";
  readonly delegatedFrom?: OrchestrationV2AppThread["delegatedFrom"];
  readonly now?: DateTime.Utc;
}): OrchestrationV2AppThread => {
  const timestamp = input.now ?? SESSION_VIEW_TEST_NOW;
  return {
    createdBy: input.createdBy ?? "user",
    creationSource: input.createdBy === "agent" ? "mcp" : "web",
    id: input.id,
    projectId: input.projectId ?? ProjectId.make("project:session-views"),
    title: `Thread ${input.id}`,
    providerInstanceId: SESSION_VIEW_TEST_INSTANCE_ID,
    modelSelection: SESSION_VIEW_TEST_MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: input.parentThreadId ?? null,
      relationshipToParent: input.relationshipToParent ?? null,
      rootThreadId: input.rootThreadId ?? input.id,
    },
    forkedFrom: null,
    ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
    ...(input.tags === undefined ? {} : { tags: input.tags }),
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};

export const makeSessionViewBaseTurnItem = (
  threadId: ThreadId,
  runId: RunId,
  ordinal: number,
  id: string,
  now: DateTime.Utc = SESSION_VIEW_TEST_NOW,
) => ({
  id: TurnItemId.make(id),
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

export const makeSessionViewReadPage = (
  thread: OrchestratorMcpThreadDetail,
  items: ReadonlyArray<OrchestratorMcpThreadTimelineItem>,
  overrides: Partial<Omit<OrchestratorMcpThreadReadResult, "thread" | "items">> = {},
): OrchestratorMcpThreadReadResult => ({
  thread,
  recentRuns: [],
  items,
  nextPosition: items.at(-1)?.position ?? null,
  hasMore: false,
  ...overrides,
});

export const makeSessionViewThreadDetail = (
  overrides: Partial<OrchestratorMcpThreadDetail> = {},
): OrchestratorMcpThreadDetail => ({
  threadId: ThreadId.make("thread:session-view"),
  projectId: ProjectId.make("project:session-view"),
  title: "Session view test",
  createdBy: "user",
  creationSource: "web",
  status: "completed",
  latestRunId: RunId.make("run:session-view-1"),
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
  runtimeMode: "full-access",
  interactionMode: "default",
  linkedPullRequest: null,
  titleRegeneration: null,
  branch: null,
  worktreePath: null,
  parentThreadId: null,
  relationshipToParent: null,
  runCount: 1,
  itemCount: 0,
  pendingRequestCount: 0,
  archived: false,
  settled: false,
  settledAt: null,
  snoozed: false,
  snoozedUntil: null,
  createdAt: "2026-08-04T12:00:00.000Z",
  updatedAt: "2026-08-04T12:00:10.000Z",
  ...overrides,
});

export const makeSessionViewTimelineItem = (
  overrides: Omit<Partial<OrchestratorMcpThreadTimelineItem>, "itemId"> & {
    readonly position: number;
    readonly itemId: string;
    readonly type: string;
  },
): OrchestratorMcpThreadTimelineItem => ({
  visibility: "local",
  sourceThreadId: ThreadId.make("thread:session-view"),
  runId: RunId.make("run:session-view-1"),
  messageId: null,
  createdBy: "user",
  creationSource: "web",
  status: "completed",
  title: null,
  text: "",
  textTruncated: false,
  nextTextOffset: null,
  updatedAt: "2026-08-04T12:00:01.000Z",
  ...overrides,
  itemId: TurnItemId.make(overrides.itemId),
});
