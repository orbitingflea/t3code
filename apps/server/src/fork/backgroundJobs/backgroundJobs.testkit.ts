import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

export function makeThreadShell(
  threadId: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const now = DateTime.makeUnsafe("2026-12-12T20:00:00.000Z");
  return {
    id: threadId,
    projectId: ProjectId.make("project-1"),
    title: "Test thread",
    providerInstanceId: ProviderInstanceId.make("pi"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("pi"),
      model: "claude-opus-5-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    createdBy: "user",
    creationSource: "ui",
    lineage: {
      rootThreadId: threadId,
      parentThreadId: null,
      relationshipToParent: null,
    },
    tags: [],
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    autoSettleDisabledAt: null,
    pinnedAt: null,
    snoozedUntil: null,
    ...overrides,
  } as OrchestrationV2ThreadShell;
}

export const withTempDir = <A, E, R>(
  fn: (dir: string) => Effect.Effect<A, E, R>,
  prefix = "t3-bg-test-",
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix });
      return yield* fn(dir);
    }),
  ).pipe(Effect.provide(NodeServices.layer));
