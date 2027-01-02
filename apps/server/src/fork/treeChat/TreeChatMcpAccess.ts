import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TREE_CHAT_DELETE_TOOL_NAME,
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_EXPORT_TOOL_NAME,
  TreeChatError,
} from "@t3tools/contracts/fork/treeChat";
import { TREE_CHAT_DIRECT_TOOLS } from "@t3tools/provider-core/server/fork/directTools";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import type * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import { threadWorkspaceRoot } from "../../project/threadWorkspaceRoot.ts";
import { WorkspaceFileSystem } from "../../workspace/WorkspaceFileSystem.ts";
import { isTreeChatPanelEnvEnabled } from "./treeChatCapability.ts";

const CLAUDE_NON_READ_ONLY_TREE_CHAT_TOOLS = new Set<string>([
  TREE_CHAT_EDIT_TOOL_NAME,
  TREE_CHAT_DELETE_TOOL_NAME,
  TREE_CHAT_EXPORT_TOOL_NAME,
]);

export const CLAUDE_READ_ONLY_TREE_CHAT_MCP_TOOLS: ReadonlyArray<string> =
  TREE_CHAT_DIRECT_TOOLS.filter((name) => !CLAUDE_NON_READ_ONLY_TREE_CHAT_TOOLS.has(name)).map(
    (name) => `mcp__t3-code__${name}`,
  );

/** `McpSchema.EnabledWhen` for Tree Chat tools: enabled for thread callers unless `T3CODE_TREE_CHAT_PANEL` is off. */
export const treeChatThreadsOnly = (): boolean => {
  if (!isTreeChatPanelEnvEnabled()) return false;
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.thread !== undefined;
};

export function makeTreeChatTool<
  const Name extends string,
  P extends Schema.Constraint,
  S extends Schema.Constraint,
>(
  name: Name,
  options: {
    title: string;
    description: string;
    parameters: P;
    success: S;
    idempotent: boolean;
    readonly?: boolean;
    destructive?: boolean;
  },
) {
  return Tool.make(name, {
    description: options.description,
    parameters: options.parameters,
    success: options.success,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService,
      Path.Path,
      ProjectService,
    ],
  })
    .annotate(Tool.Title, options.title)
    .annotate(Tool.Readonly, options.readonly ?? true)
    .annotate(Tool.Destructive, options.destructive ?? false)
    .annotate(Tool.Idempotent, options.idempotent)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, treeChatThreadsOnly);
}

export const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export function mapTreeChatError(error: TreeChatError) {
  return new OrchestratorMcpFailure({
    code:
      error.code === "not_found" || error.code === "invalid_request"
        ? "invalid_request"
        : error.code === "disabled"
          ? "capability_denied"
          : "orchestration_error",
    message: error.message,
  });
}

export const callerThreadId = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map(({ thread }) => thread!.threadId),
);

export const exportOutput = Effect.fn("TreeChatTools.exportOutput")(function* (
  threadId: ThreadId,
  dir: string,
) {
  const path = yield* Path.Path;
  if (!path.isAbsolute(dir)) return yield* invalid("outputDir must be an absolute directory path.");
  const cwd = yield* threadWorkspaceRoot(threadId);
  if (!cwd) return yield* invalid("Thread workspace is unavailable.");
  const files = yield* Effect.serviceOption(WorkspaceFileSystem);
  if (Option.isNone(files)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Workspace exports are unavailable on this server.",
    });
  }
  const outside = new TreeChatError({
    code: "invalid_request",
    message: "Export files must stay inside the thread workspace.",
  });
  const duplicate = new TreeChatError({
    code: "invalid_request",
    message: "Export files must resolve to distinct destinations.",
  });
  const failed = new TreeChatError({ code: "internal", message: "Failed to write export files." });
  const write = Effect.fn("TreeChatTools.writeExport")(function* (
    entries: ReadonlyArray<readonly [string, string]>,
  ) {
    const inputs = entries.map(([file, contents]) => ({
      cwd,
      relativePath: path.relative(cwd, file),
      contents,
    }));
    const written = yield* files.value
      .writeFiles(inputs)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "WorkspaceDuplicateWriteTargetError"
            ? duplicate
            : error._tag === "WorkspacePathOutsideRootError" ||
                error._tag === "WorkspaceFilePathEscapeError" ||
                (error._tag === "WorkspaceFileSystemOperationError" &&
                  error.operation === "realpath-target" &&
                  Predicate.hasProperty(error.cause, "code") &&
                  (error.cause.code === "ENOENT" ||
                    error.cause.code === "ELOOP" ||
                    error.cause.code === "ENOTDIR"))
              ? outside
              : failed,
        ),
      );
    return written.map((result) => result.byteLength);
  });
  return { dir, write };
});
