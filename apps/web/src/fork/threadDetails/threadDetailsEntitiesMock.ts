import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";

export function createThreadDetailsEntitiesMock<T extends Record<string, unknown>>(
  actual: T,
  options: {
    readonly environmentId: string;
    readonly threadId: string;
    readonly projectId: string;
    readonly projectName: string;
    readonly worktreePath: string;
    readonly getPullRequests?: () => ReadonlyArray<ThreadPullRequestLink>;
  },
) {
  const envId = EnvironmentId.make(options.environmentId);
  const threadShell = () => ({
    id: options.threadId,
    environmentId: options.environmentId,
    projectId: options.projectId,
    worktreePath: options.worktreePath,
    branch: null,
    runtime: null,
    pullRequests: options.getPullRequests?.() ?? [],
  });
  return {
    ...actual,
    useProject: (() => ({
      id: options.projectId,
      environmentId: options.environmentId,
      title: options.projectName,
      workspaceRoot: options.worktreePath,
      scripts: [],
    })) as never,
    useProjects: (() => []) as never,
    useQuietThreadShell: threadShell as never,
    readThreadShell: threadShell as never,
    useServerConfigs: (() =>
      new Map([
        [
          envId,
          {
            scratchWorkspaceRoot: "/home/user/.t3/scratch",
            environment: { capabilities: { pullRequests: true } },
          },
        ],
      ])) as never,
    useServerConfigEnvironmentIds: () => new Set([envId]),
  };
}
