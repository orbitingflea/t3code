import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";

export type NewTaskDraftRouteParams = {
  readonly requestId?: string;
  readonly environmentId?: string | string[];
  readonly projectId?: string | string[];
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly title?: string | string[];
  readonly cloning?: string | string[];
  readonly draftId?: string | string[];
  readonly incomingShareId?: string | string[];
  readonly classicThread?: boolean;
  /** The group the new thread joins, when the draft starts from a group heading. */
  readonly group?: ThreadGroup;
};

export function isDraftThreadRoute(
  route:
    | {
        readonly name: string;
        readonly params?: object;
      }
    | undefined,
) {
  return (
    route?.name === "Thread" && Boolean((route.params as { draft?: unknown } | undefined)?.draft)
  );
}

export function submittedThreadParams(environmentId: string, threadId: string) {
  return { draft: undefined, environmentId, threadId };
}

export function draftRouteIdentity(draft: NewTaskDraftRouteParams): string {
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  return JSON.stringify([
    draft.requestId,
    first(draft.draftId),
    first(draft.environmentId),
    first(draft.projectId),
    draft.branch ?? null,
    draft.worktreePath ?? null,
    first(draft.incomingShareId),
    draft.group?.id ?? null,
  ]);
}

const THREAD_SUBROUTES_WITHOUT_THREAD_ID = new Set([
  "NewTaskFiles",
  "NewTaskFile",
  "NewTaskAttachment",
  "ThreadLocalPreview",
]);

function firstStringParam(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.length > 0 ? first : undefined;
}

export type ViewedThreadRoute = {
  readonly key: string;
  readonly name?: string;
  readonly params?: {
    readonly environmentId?: unknown;
    readonly viaEnvironmentId?: unknown;
    readonly threadId?: unknown;
    readonly draft?: { readonly environmentId?: unknown; readonly draftId?: unknown };
  };
};

/**
 * The environment of the thread or draft route on screen, or undefined on non-thread routes such
 * as environment settings, pull requests, issues, or workflow runs.
 */
export function viewedThreadRouteEnvironmentId(
  route: ViewedThreadRoute | undefined,
  readDraftEnvironment: (route: ViewedThreadRoute) => string | undefined,
): string | undefined {
  const params = route?.params;
  if (firstStringParam(params?.threadId) !== undefined) {
    return firstStringParam(params?.viaEnvironmentId) ?? firstStringParam(params?.environmentId);
  }
  if (route === undefined) return undefined;
  if (params?.draft !== undefined) {
    return readDraftEnvironment(route);
  }
  if (route.name !== undefined && THREAD_SUBROUTES_WITHOUT_THREAD_ID.has(route.name)) {
    return firstStringParam(params?.environmentId);
  }
  return undefined;
}
