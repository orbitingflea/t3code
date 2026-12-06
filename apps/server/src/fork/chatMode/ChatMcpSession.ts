import {
  isChatThread,
  type ProviderInstanceId,
  type ProviderSessionId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";

export interface ChatMcpAttrs {
  readonly subagent: boolean;
  readonly chatThread: boolean;
}

export interface ChatMcpAttachTarget {
  readonly providerSessionId: ProviderSessionId;
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
}

export interface ChatMcpOpenTarget {
  readonly providerSessionId: ProviderSessionId;
  readonly threadId: ThreadId;
  readonly modelSelection: { readonly instanceId: ProviderInstanceId };
}

export interface ChatMcpSessionPreparerInput<TPrepared, TAttachError, TOpenError> {
  readonly configureMcp: boolean;
  readonly projectionStore: Pick<ProjectionStore.ProjectionStoreV2Shape, "getThread">;
  readonly prepareMcpSession: (
    threadId: ThreadId,
    providerInstanceId: ProviderInstanceId,
    chatMcp: ChatMcpAttrs | undefined,
  ) => Effect.Effect<TPrepared>;
  readonly withActivityError: <A>(
    providerSessionId: ProviderSessionId,
    effect: Effect.Effect<A, ProjectionStore.ProjectionStoreV2Error>,
  ) => Effect.Effect<A, TAttachError>;
  readonly ProviderSessionOpenError: new (args: {
    readonly instanceId: ProviderInstanceId;
    readonly providerSessionId: ProviderSessionId;
    readonly cause: ProjectionStore.ProjectionStoreV2Error;
  }) => TOpenError;
}

/**
 * Resolves fail-closed thread attributes (subagent and Chat-mode) outside upstream
 * `prepareMcpSession` so its signature and call sites stay aligned with upstream.
 */
export const makeChatMcpSessionPreparer = <TPrepared, TAttachError, TOpenError>(
  input: ChatMcpSessionPreparerInput<TPrepared, TAttachError, TOpenError>,
) => {
  const prepare = (threadId: ThreadId, providerInstanceId: ProviderInstanceId) =>
    !input.configureMcp
      ? input.prepareMcpSession(threadId, providerInstanceId, undefined)
      : input.projectionStore.getThread(threadId).pipe(
          Effect.flatMap((thread) =>
            input.prepareMcpSession(threadId, providerInstanceId, {
              subagent: thread.lineage.relationshipToParent === "subagent",
              chatThread: isChatThread(thread),
            }),
          ),
        );

  const prepareForAttach = Effect.fn("ChatMcpSession.prepareForAttach")(function* (
    target: ChatMcpAttachTarget,
  ) {
    return yield* input.withActivityError(
      target.providerSessionId,
      prepare(target.threadId, target.providerInstanceId),
    );
  });

  const prepareForOpen = Effect.fn("ChatMcpSession.prepareForOpen")(function* (
    target: ChatMcpOpenTarget,
  ) {
    return yield* prepare(target.threadId, target.modelSelection.instanceId).pipe(
      Effect.mapError(
        (cause) =>
          new input.ProviderSessionOpenError({
            instanceId: target.modelSelection.instanceId,
            providerSessionId: target.providerSessionId,
            cause,
          }),
      ),
    );
  });

  return {
    prepareForAttach,
    prepareForOpen,
  };
};
