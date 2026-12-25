import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "../../orchestration-v2/PendingSettleScripts.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderSessionRuntime from "../../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as AgentSessionScanner from "../../project/AgentSessionScanner.ts";
import * as ReviewService from "../../review/ReviewService.ts";
import { ServerActivation } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as StorageCleanup from "../../storageCleanup.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as KnownWorkspaces from "../../workspace/KnownWorkspaces.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { makeIsManagedWorktreePath } from "../../worktreesDirectory.ts";

function reviewLayer(input: {
  readonly workspaceRoot: string;
  readonly baseDir: string;
  readonly previousWorktreesDirectories?: ReadonlyArray<string>;
  readonly projectRoots?: ReadonlyArray<string>;
}) {
  return ReviewService.layer.pipe(
    Layer.provide(KnownWorkspaces.layer),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        listShells: () =>
          Effect.succeed(
            (input.projectRoots ?? []).map((workspaceRoot, index) => ({
              id: ProjectId.make(`project-${index}`),
              title: `Project ${index}`,
              workspaceRoot,
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            })),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
        get: () => Effect.die("unexpected VCS registry get"),
        resolve: () => Effect.die("unexpected VCS registry resolve"),
        detect: () => Effect.succeed(null),
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        listWorktreePaths: () => Effect.succeed([]),
      }),
    ),
    Layer.provide(
      ServerSettings.ServerSettingsService.layerTest({
        previousWorktreesDirectories: [...(input.previousWorktreesDirectories ?? [])],
      }),
    ),
    Layer.provide(ServerConfig.layerTest(input.workspaceRoot, input.baseDir)),
    Layer.provideMerge(NodeServices.layer),
  );
}

describe("checkout cache exclusion across server services", () => {
  it.live(
    "StorageCleanup keeps checkout caches in current and nested previous locations out of reports",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const previous = `${config.worktreesDir}/old`;
        const orphan = `${config.worktreesDir}/repository/orphan`;
        const caches = [config.worktreesDir, previous].map((root) => `${root}/.t3-checkout-cache`);
        for (const folder of [
          orphan,
          ...caches.map((cache) => `${cache}/0123456789abcdef/bucket`),
        ]) {
          yield* fs.makeDirectory(folder, { recursive: true });
        }
        for (const folder of [
          orphan,
          previous,
          ...caches,
          ...caches.map((cache) => `${cache}/0123456789abcdef`),
        ]) {
          yield* fs.utimes(folder, 1, 1);
        }

        const activated = yield* Deferred.make<void>();
        const cleanupLayer = StorageCleanup.layer.pipe(
          Layer.provide(
            ServerSettings.ServerSettingsService.layerTest({
              ...DEFAULT_SERVER_SETTINGS,
              previousWorktreesDirectories: [previous],
              storageCleanup: {
                ...DEFAULT_SERVER_SETTINGS.storageCleanup,
                worktreeAfterDays: 7,
                worktreeOnDelete: true,
              },
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectStore.ProjectStoreV2)({
              list: () => Effect.succeed([]),
              listShells: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getShellSnapshot: () =>
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 0,
                  threads: [],
                  archivedThreads: [],
                }),
              getThreadWorktreePaths: () => Effect.succeed([]),
              getThreadShell: () => Effect.succeed(null),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getShellSnapshot: () =>
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 0,
                  threads: [],
                  archivedThreads: [],
                }),
              dispatch: () => Effect.succeed({ sequence: 0, storedEvents: [] }),
            }),
          ),
          Layer.provide(
            Layer.mock(GitWorkflowService.GitWorkflowService)({
              currentBranch: () => Effect.succeed(null),
            }),
          ),
          Layer.provide(
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              isLive: () => Effect.succeed(false),
            }),
          ),
          Layer.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
          Layer.provide(
            Layer.mock(EventSink.EventSinkV2)({
              write: () => Effect.succeed([]),
            }),
          ),
          Layer.provide(
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.empty,
            }),
          ),
          Layer.provide(
            Layer.succeed(SqlClient.SqlClient, (() =>
              Effect.succeed([])) as unknown as SqlClient.SqlClient),
          ),
          Layer.provide(
            Layer.mock(GitManager.GitManager)({
              invalidateStatus: () => Effect.void,
              branchPullRequest: () => Effect.succeed(null),
            }),
          ),
          Layer.provide(
            Layer.mock(TerminalManager.TerminalManager)({
              listMetadata: Effect.succeed([]),
            }),
          ),
          Layer.provide(
            Layer.mock(PendingSettleScripts.PendingSettleScripts)({
              has: () => false,
              isQueued: () => false,
              track: () => (effect) => effect,
              unstarted: [],
            }),
          ),
          Layer.provide(ThreadCommandExecutor.layer),
          Layer.provide(Layer.succeed(ServerActivation, Deferred.await(activated))),
          Layer.provide(
            Layer.mock(TaskFolders.TaskFolders)({
              find: () => Effect.succeed(null),
            }),
          ),
        );

        const report = yield* Effect.gen(function* () {
          const service = yield* StorageCleanup.StorageCleanup;
          return yield* service.runNow;
        }).pipe(Effect.provide(cleanupLayer));

        expect(report.entries).toEqual([
          expect.objectContaining({ path: orphan, outcome: "kept" }),
        ]);
      }).pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-checkout-cleanup-" }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
  );

  it.effect(
    "ReviewService rejects checkout caches and home caches but allows symlinked cache targets",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-review-cache-workspace-",
        });
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-cache-base-" });
        const previous = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-cache-previous-" });

        const cache = `${previous}/.t3-checkout-cache/0123456789abcdef`;
        yield* fs.makeDirectory(cache, { recursive: true });
        const cacheError = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review.getDiffPreview({ cwd: cache }).pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            reviewLayer({ workspaceRoot, baseDir, previousWorktreesDirectories: [previous] }),
          ),
        );
        assert.strictEqual(cacheError._tag, "VcsRepositoryDetectionError");

        // A T3 home inside a registered project keeps its own checkout cache out too, also when
        // its caches folder links elsewhere in the project.
        const projectRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-review-cache-project-",
        });
        yield* fs.makeDirectory(`${projectRoot}/elsewhere/caches`, { recursive: true });
        yield* fs.makeDirectory(`${projectRoot}/linked/.t3`, { recursive: true });
        yield* fs.symlink(`${projectRoot}/elsewhere/caches`, `${projectRoot}/linked/.t3/caches`);
        for (const [home, caches] of [
          [`${projectRoot}/.t3`, `${projectRoot}/.t3/caches`],
          [`${projectRoot}/linked/.t3`, `${projectRoot}/elsewhere/caches`],
        ] as const) {
          const homeCache = `${caches}/worktree-checkouts/bucket/entry/files`;
          yield* fs.makeDirectory(homeCache, { recursive: true });
          const homeCacheError = yield* Effect.gen(function* () {
            const review = yield* ReviewService.ReviewService;
            return yield* review.getDiffPreview({ cwd: homeCache }).pipe(Effect.flip);
          }).pipe(
            Effect.provide(
              reviewLayer({ workspaceRoot, baseDir: home, projectRoots: [projectRoot] }),
            ),
          );
          assert.match(
            "detail" in homeCacheError ? homeCacheError.detail : "",
            /must stay within the configured workspace root/,
          );
        }

        // A reserved folder that is a link never holds a cache, so its target stays the project's.
        const linkedRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-review-cache-linked-" });
        const relocated = `${projectRoot}/relocated-cache`;
        yield* fs.makeDirectory(`${relocated}/0123456789abcdef/bucket`, { recursive: true });
        yield* fs.symlink(relocated, `${linkedRoot}/.t3-checkout-cache`);
        const linkedTarget = yield* Effect.gen(function* () {
          const review = yield* ReviewService.ReviewService;
          return yield* review.getDiffPreview({ cwd: `${relocated}/0123456789abcdef/bucket` });
        }).pipe(
          Effect.provide(
            reviewLayer({
              workspaceRoot,
              baseDir,
              previousWorktreesDirectories: [linkedRoot],
              projectRoots: [projectRoot],
            }),
          ),
        );
        assert.strictEqual(linkedTarget.cwd, `${relocated}/0123456789abcdef/bucket`);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("AgentSessionScanner excludes checkout caches from scanned workspaces", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const claudeHomePath = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-scanner-cache-claude-",
      });
      const codexHomePath = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-scanner-cache-codex-",
      });
      const checkoutCacheCwd = path.join(claudeHomePath, "w", ".t3-checkout-cache", "k", "files");
      yield* fs.makeDirectory(checkoutCacheCwd, { recursive: true });
      const transcriptPath = path.join(claudeHomePath, "projects", "-cache", "a.jsonl");
      yield* fs.makeDirectory(path.dirname(transcriptPath), { recursive: true });
      yield* fs.writeFileString(
        transcriptPath,
        `${JSON.stringify({ type: "user", cwd: checkoutCacheCwd, sessionId: "session-cache" })}\n`,
      );

      const scannerLayer = AgentSessionScanner.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({
              providerInstances: {
                [ProviderInstanceId.make("claudeAgent")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  config: { homePath: claudeHomePath },
                },
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { homePath: codexHomePath },
                },
                [ProviderInstanceId.make("pi")]: {
                  driver: ProviderDriverKind.make("pi"),
                  enabled: true,
                  environment: [
                    {
                      name: "PI_CODING_AGENT_DIR",
                      value: `${claudeHomePath}/pi-agent`,
                      sensitive: false,
                    },
                    { name: "PI_CODING_AGENT_SESSION_DIR", value: "", sensitive: false },
                  ],
                  config: {},
                },
              },
            }),
            ServerConfig.layerTest(claudeHomePath, { prefix: "t3-scanner-cache-config-" }),
            Layer.mock(ProjectStore.ProjectStoreV2)({ listShells: () => Effect.succeed([]) }),
            Layer.mock(ProviderSessionRuntime.ProviderSessionRuntimeRepository)({
              list: () => Effect.succeed([]),
            }),
          ),
        ),
      );

      const result = yield* Effect.gen(function* () {
        const scanner = yield* AgentSessionScanner.AgentSessionScanner;
        return yield* scanner.scan;
      }).pipe(Effect.provide(scannerLayer));

      expect(result.candidates).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("makeIsManagedWorktreePath rejects the checkout cache inside the managed folder", () =>
    Effect.gen(function* () {
      const managedWorktreesDir = "/tmp/managed-worktrees";
      const isManaged = yield* makeIsManagedWorktreePath.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(ServerConfig.ServerConfig)({
              worktreesDir: managedWorktreesDir,
              worktreeCheckoutCacheDir: "/tmp/managed-caches/worktree-checkouts",
              stateDir: "/tmp/managed-state",
            } as ServerConfig.ServerConfig["Service"]),
            ServerSettings.layerTest(),
          ),
        ),
      );
      expect(yield* isManaged(`${managedWorktreesDir}/.t3-checkout-cache/0123456789abcdef`)).toBe(
        false,
      );
      expect(yield* isManaged(`${managedWorktreesDir}/project/feature-restore`)).toBe(true);
    }),
  );
});
