import {
  CommandId,
  MessageId,
  silentTriggerMessageId,
  TREE_CHAT_REPLY_TOOL_NAME,
  TreeChatError,
  TreeNodeId,
  type RunId,
  type ThreadId,
  type TreeChatCompactionBoundary,
  type TreeChatNode,
  type TreeChatPostUserNodeInput,
  type TreeChatPostUserNodeResult,
  type TreeChatSnapshot,
  type TreeChatStreamEvent,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { isTreeChatPanelEnvEnabled } from "./treeChatCapability.ts";
import {
  ensureTreeChatSchema,
  getTreeChatLatestSeq,
  getTreeChatNodesByIds,
  insertTreeChatNode,
  listTreeChatNodes,
} from "./TreeChatStore.ts";

const PARENT_EXCERPT_MAX_CHARS = 240;

function excerptText(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= PARENT_EXCERPT_MAX_CHARS) return singleLine;
  return `${singleLine.slice(0, PARENT_EXCERPT_MAX_CHARS - 1)}…`;
}

function formatTreeChatUserTriggerPrompt(input: {
  readonly node: TreeChatNode;
  readonly parentNodes: ReadonlyArray<TreeChatNode>;
  readonly editedFromNode?: TreeChatNode | undefined;
}): string {
  const lines: Array<string> = [
    `[Tree Chat] User added card \`${input.node.id}\` on the right-panel Tree Chat canvas.`,
  ];
  if (input.parentNodes.length === 0) {
    lines.push("Parent: (new root card)");
  } else {
    for (const parent of input.parentNodes) {
      lines.push(`Parent \`${parent.id}\` (${parent.role}): "${excerptText(parent.text)}"`);
    }
  }
  if (input.editedFromNode !== undefined) {
    lines.push(
      `Edited sibling of \`${input.editedFromNode.id}\` (history preserved; answer this new sibling).`,
    );
  }
  if (input.node.quote !== null && input.node.quote.trim().length > 0) {
    lines.push(`Quoted excerpt: "${input.node.quote.trim()}"`);
  }
  lines.push("");
  lines.push(input.node.text);
  lines.push("");
  lines.push(
    `Reply on the Tree Chat canvas by calling \`${TREE_CHAT_REPLY_TOOL_NAME}\` with \`parentId: "${input.node.id}"\` (you may call it once or multiple times to create sibling cards). Keep normal linear chat replies in left chat only when needed.`,
  );
  return lines.join("\n");
}

export interface PostAssistantTreeNodeInput {
  readonly threadId: ThreadId;
  readonly parentIds: ReadonlyArray<TreeNodeId>;
  readonly text: string;
  readonly quote?: string | null | undefined;
  readonly sourceRunId?: RunId | null | undefined;
  readonly clientRequestId?: string | null | undefined;
}

export interface TreeChatServiceShape {
  readonly getTree: (
    threadId: ThreadId,
    options?: { readonly afterSeq?: number | undefined },
  ) => Effect.Effect<TreeChatSnapshot, TreeChatError>;
  readonly postUserNode: (
    input: TreeChatPostUserNodeInput,
  ) => Effect.Effect<TreeChatPostUserNodeResult, TreeChatError>;
  readonly postAssistantNode: (
    input: PostAssistantTreeNodeInput,
  ) => Effect.Effect<TreeChatPostUserNodeResult, TreeChatError>;
  readonly subscribe: (threadId: ThreadId) => Stream.Stream<TreeChatStreamEvent, TreeChatError>;
}

export class TreeChatService extends Context.Service<TreeChatService, TreeChatServiceShape>()(
  "t3/fork/treeChat/TreeChatService",
) {}

const disabledError = new TreeChatError({
  code: "disabled",
  message: "Tree Chat panel is disabled on this server.",
});

export interface MakeTreeChatServiceOptions {
  readonly isEnabled?: () => boolean;
}

const makeTreeChatService = Effect.fn("TreeChatService.make")(function* (
  options?: MakeTreeChatServiceOptions,
) {
  const sql = yield* SqlClient.SqlClient;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const isEnabled = options?.isEnabled ?? isTreeChatPanelEnvEnabled;

  yield* ensureTreeChatSchema(sql);

  const events =
    yield* PubSub.sliding<Extract<TreeChatStreamEvent, { readonly type: "node.added" }>>(128);

  const publishNodeAdded = (threadId: ThreadId, node: TreeChatNode, latestSeq: number) =>
    PubSub.publish(events, {
      type: "node.added" as const,
      threadId,
      node,
      latestSeq,
    });

  const assertEnabled = Effect.suspend(() =>
    isEnabled() ? Effect.void : Effect.fail(disabledError),
  );

  const readCompactions = Effect.fn("TreeChatService.readCompactions")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<ReadonlyArray<TreeChatCompactionBoundary>> {
    const records = yield* threadManagement
      .getThreadRecords(threadId, ["turnItems"], { turnItemTypes: ["compaction"] })
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return [];
    return records.turnItems
      .filter((item) => item.type === "compaction")
      .map((item) => ({
        id: item.id,
        createdAt: DateTime.formatIso(item.completedAt ?? item.startedAt ?? item.updatedAt),
        summary: item.summary ?? null,
      }));
  });

  const getTree: TreeChatServiceShape["getTree"] = Effect.fn("TreeChatService.getTree")(
    function* (threadId, getOptions) {
      yield* assertEnabled;
      const [nodes, latestSeq, compactions] = yield* Effect.all([
        listTreeChatNodes(sql, threadId, getOptions).pipe(
          Effect.mapError(
            (error) =>
              new TreeChatError({
                code: "internal",
                message: `Failed to load Tree Chat nodes: ${String(error)}`,
              }),
          ),
        ),
        getTreeChatLatestSeq(sql, threadId).pipe(
          Effect.mapError(
            (error) =>
              new TreeChatError({
                code: "internal",
                message: `Failed to load Tree Chat sequence: ${String(error)}`,
              }),
          ),
        ),
        readCompactions(threadId),
      ]);
      return {
        threadId,
        nodes,
        compactions,
        latestSeq,
      };
    },
  );

  const postUserNode: TreeChatServiceShape["postUserNode"] = Effect.fn(
    "TreeChatService.postUserNode",
  )(function* (input) {
    yield* assertEnabled;
    const trimmedText = input.text.trim();
    if (trimmedText.length === 0) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: "Tree Chat card text cannot be empty.",
      });
    }

    const shell = yield* threadManagement.getThreadShell(input.threadId).pipe(
      Effect.mapError(
        (error) =>
          new TreeChatError({
            code: "internal",
            message: `Failed to inspect thread ${input.threadId}: ${String(error)}`,
          }),
      ),
    );
    if (shell === null || shell.deletedAt !== null) {
      return yield* new TreeChatError({
        code: "not_found",
        message: `Thread ${input.threadId} was not found.`,
      });
    }
    if (shell.archivedAt !== null) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: `Thread ${input.threadId} is archived.`,
      });
    }

    const now = DateTime.formatIso(yield* DateTime.now);
    const id = TreeNodeId.make(`tc-${yield* random.uuidV4()}`);
    const quote =
      input.quote === undefined || input.quote === null || input.quote.trim().length === 0
        ? null
        : input.quote.trim();
    const editedFromId = input.editedFromId ?? null;

    const inserted = yield* insertTreeChatNode(sql, {
      id,
      threadId: input.threadId,
      parents: input.parentIds,
      role: "user",
      text: trimmedText,
      quote,
      sourceRunId: null,
      editedFromId,
      createdAt: now,
      clientRequestId: input.clientRequestId,
    });

    if (inserted.created) {
      yield* publishNodeAdded(input.threadId, inserted.node, inserted.latestSeq);
    }

    const lookupIds = [
      ...inserted.node.parents,
      ...(inserted.node.editedFromId === null ? [] : [inserted.node.editedFromId]),
    ];
    const referenced = yield* getTreeChatNodesByIds(sql, input.threadId, lookupIds).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<TreeChatNode>),
    );
    const byId = new Map(referenced.map((item) => [item.id, item] as const));
    const parentNodes = inserted.node.parents.flatMap((parentId) => {
      const found = byId.get(parentId);
      return found === undefined ? [] : [found];
    });
    const editedFromNode =
      inserted.node.editedFromId === null ? undefined : byId.get(inserted.node.editedFromId);

    const prompt = formatTreeChatUserTriggerPrompt({
      node: inserted.node,
      parentNodes,
      editedFromNode,
    });

    yield* threadManagement
      .sendToThread({
        projectId: shell.projectId,
        commandId: CommandId.make(`fork:tree-chat:post:${input.threadId}:${input.clientRequestId}`),
        threadId: input.threadId,
        messageId: silentTriggerMessageId(MessageId.make(`tree-chat:${inserted.node.id}`)),
        text: prompt,
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new TreeChatError({
              code: "internal",
              message: `Saved card ${inserted.node.id}, but failed to trigger agent: ${error.message}`,
            }),
        ),
      );

    return {
      node: inserted.node,
      latestSeq: inserted.latestSeq,
    };
  });

  const postAssistantNode: TreeChatServiceShape["postAssistantNode"] = Effect.fn(
    "TreeChatService.postAssistantNode",
  )(function* (input) {
    yield* assertEnabled;
    const trimmedText = input.text.trim();
    if (trimmedText.length === 0) {
      return yield* new TreeChatError({
        code: "invalid_request",
        message: "Tree Chat reply text cannot be empty.",
      });
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    const id = TreeNodeId.make(`tc-${yield* random.uuidV4()}`);
    const quote =
      input.quote === undefined || input.quote === null || input.quote.trim().length === 0
        ? null
        : input.quote.trim();

    const inserted = yield* insertTreeChatNode(sql, {
      id,
      threadId: input.threadId,
      parents: input.parentIds,
      role: "assistant",
      text: trimmedText,
      quote,
      sourceRunId: input.sourceRunId ?? null,
      editedFromId: null,
      createdAt: now,
      clientRequestId: input.clientRequestId ?? null,
    });

    if (inserted.created) {
      yield* publishNodeAdded(input.threadId, inserted.node, inserted.latestSeq);
    }

    return {
      node: inserted.node,
      latestSeq: inserted.latestSeq,
    };
  });

  const subscribe: TreeChatServiceShape["subscribe"] = (threadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* assertEnabled;
        const subscription = yield* PubSub.subscribe(events);
        const initial = yield* getTree(threadId);
        const initialSeq = initial.latestSeq;
        const initialEvent: TreeChatStreamEvent = {
          type: "snapshot",
          snapshot: initial,
        };
        const liveEvents = Stream.fromSubscription(subscription).pipe(
          Stream.filter((event) => event.threadId === threadId && event.node.seq > initialSeq),
        );
        return Stream.concat(Stream.succeed(initialEvent), liveEvents);
      }),
    );

  return TreeChatService.of({
    getTree,
    postUserNode,
    postAssistantNode,
    subscribe,
  });
});

export const layer = Layer.effect(TreeChatService, makeTreeChatService());

export const layerWithOptions = (options: MakeTreeChatServiceOptions) =>
  Layer.effect(TreeChatService, makeTreeChatService(options));

const failDisabled = () => Effect.fail(disabledError);

const unavailableService = TreeChatService.of({
  getTree: failDisabled,
  postUserNode: failDisabled,
  postAssistantNode: failDisabled,
  subscribe: () => Stream.fail(disabledError),
});

export const orUnavailable: Effect.Effect<TreeChatServiceShape> = Effect.serviceOption(
  TreeChatService,
).pipe(Effect.map(Option.getOrElse(() => unavailableService)));
