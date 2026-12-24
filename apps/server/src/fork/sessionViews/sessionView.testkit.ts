import { ProjectId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestratorMcpThreadDetail,
  OrchestratorMcpThreadTimelineItem,
} from "@t3tools/contracts/orchestratorMcp";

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
