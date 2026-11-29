import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthFilesystemReadScope, TASK_DASHBOARD_WS_METHODS } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { requiredScopeForRpcMethod } from "../../auth/RpcAuthorization.ts";
import { compareDashboardTasks, parseTaskFile, taskIdFromFilename } from "./parseTaskFile.ts";
import * as TaskDashboard from "./TaskDashboard.ts";

const taskMarkdown = (fields: {
  readonly id: string;
  readonly title: string;
  readonly state: "blocked" | "in_progress" | "todo" | "done";
  readonly projects?: ReadonlyArray<string>;
  readonly threadKey?: string;
  readonly status?: string;
  readonly ask?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly body?: string;
}): string => {
  const lines = [
    "---",
    `id: ${fields.id}`,
    `title: ${JSON.stringify(fields.title)}`,
    `state: ${fields.state}`,
  ];
  if (fields.projects && fields.projects.length > 0) {
    lines.push("projects:");
    for (const project of fields.projects) {
      lines.push(`  - ${JSON.stringify(project)}`);
    }
  }
  if (fields.threadKey !== undefined) {
    lines.push(`thread_key: ${JSON.stringify(fields.threadKey)}`);
  }
  if (fields.status !== undefined) {
    lines.push(`status: ${JSON.stringify(fields.status)}`);
  }
  if (fields.ask !== undefined) {
    lines.push(`ask: ${JSON.stringify(fields.ask)}`);
  }
  lines.push(`created_at: ${fields.createdAt}`);
  lines.push(`updated_at: ${fields.updatedAt}`);
  lines.push("---");
  return `${lines.join("\n")}\n${fields.body ?? ""}`;
};

describe("parseTaskFile", () => {
  it("parses valid frontmatter, deduplicates projects, and preserves Markdown body", () => {
    const raw = [
      "---",
      "id: t-7",
      'title: "Fix login: timeout"',
      "state: blocked",
      "projects:",
      "  - auth",
      "  - 'web''s'",
      "  - auth",
      "thread_key: thread-1",
      'ask: "Should timeout be 30s or 60s?"',
      "created_at: 2026-11-29T01:00:00.000001Z",
      "updated_at: 2026-11-29T02:00:00.123456Z",
      "---",
      "See `src/auth.ts` for details.\n\n- Option A\n- Option B\n",
    ].join("\n");

    const parsed = parseTaskFile(raw, "t-7");
    assert.deepEqual(parsed, {
      id: "t-7",
      title: "Fix login: timeout",
      state: "blocked",
      projects: ["auth", "web's"],
      threadKey: "thread-1",
      status: null,
      ask: "Should timeout be 30s or 60s?",
      createdAt: "2026-11-29T01:00:00.000001Z",
      updatedAt: "2026-11-29T02:00:00.123456Z",
      body: "See `src/auth.ts` for details.\n\n- Option A\n- Option B\n",
    });
  });

  it("supports YAML flow-style project lists and rejects malformed YAML frontmatter", () => {
    const flowRaw = [
      "---",
      "id: t-9",
      "title: Flow list task",
      "state: in_progress",
      "projects: [web, api, web]",
      "created_at: 2026-11-29T01:00:00Z",
      "updated_at: 2026-11-29T01:05:00Z",
      "---",
      "Body line.",
    ].join("\n");
    const parsed = parseTaskFile(flowRaw, "t-9");
    assert.deepEqual(parsed?.projects, ["web", "api"]);
    assert.equal(parsed?.body, "Body line.");

    const brokenYaml = [
      "---",
      "id: t-9",
      "title: Broken: YAML",
      "state: todo",
      "created_at: 2026-11-29T01:00:00Z",
      "updated_at: 2026-11-29T01:05:00Z",
      "---",
      "",
    ].join("\n");
    assert.isNull(parseTaskFile(brokenYaml, "t-9"));

    const duplicateKeys = [
      "---",
      "id: t-9",
      "title: First",
      "title: Second",
      "state: todo",
      "created_at: 2026-11-29T01:00:00Z",
      "updated_at: 2026-11-29T01:05:00Z",
      "---",
      "",
    ].join("\n");
    assert.isNull(parseTaskFile(duplicateKeys, "t-9"));

    const yamlAlias = [
      "---",
      "id: t-9",
      "title: &t Shared",
      "status: *t",
      "state: todo",
      "created_at: 2026-11-29T01:00:00Z",
      "updated_at: 2026-11-29T01:05:00Z",
      "---",
      "",
    ].join("\n");
    assert.isNull(parseTaskFile(yamlAlias, "t-9"));
  });

  it("rejects mismatched id, invalid state, broken ask invariant, and invalid dates", () => {
    const valid = taskMarkdown({
      id: "t-2",
      title: "Ship release",
      state: "in_progress",
      status: "Running checks",
      createdAt: "2026-11-29T01:00:00Z",
      updatedAt: "2026-11-29T01:05:00Z",
    });
    assert.isNull(parseTaskFile(valid, "t-3"));
    assert.isNull(
      parseTaskFile(
        taskMarkdown({
          id: "t-2",
          title: "Missing ask",
          state: "blocked",
          createdAt: "2026-11-29T01:00:00Z",
          updatedAt: "2026-11-29T01:05:00Z",
        }),
        "t-2",
      ),
    );
    assert.isNull(
      parseTaskFile(
        taskMarkdown({
          id: "t-2",
          title: "Stray ask",
          state: "todo",
          ask: "Should not be here",
          createdAt: "2026-11-29T01:00:00Z",
          updatedAt: "2026-11-29T01:05:00Z",
        }),
        "t-2",
      ),
    );
    assert.isNull(
      parseTaskFile(
        taskMarkdown({
          id: "t-2",
          title: "Bad date",
          state: "todo",
          createdAt: "2026-02-30T01:00:00Z",
          updatedAt: "2026-11-29T01:05:00Z",
        }),
        "t-2",
      ),
    );
  });

  it("matches task filenames and sorts by microsecond updatedAt then numeric id", () => {
    assert.equal(taskIdFromFilename("t-12.md"), "t-12");
    assert.isNull(taskIdFromFilename("t-0.md"));
    assert.isNull(taskIdFromFilename("notes.md"));

    const a = parseTaskFile(
      taskMarkdown({
        id: "t-2",
        title: "Older",
        state: "todo",
        createdAt: "2026-11-29T01:00:00.000000Z",
        updatedAt: "2026-11-29T01:00:00.000002Z",
      }),
      "t-2",
    )!;
    const b = parseTaskFile(
      taskMarkdown({
        id: "t-10",
        title: "Same time higher id",
        state: "todo",
        createdAt: "2026-11-29T01:00:00.000000Z",
        updatedAt: "2026-11-29T01:00:00.000002Z",
      }),
      "t-10",
    )!;
    const c = parseTaskFile(
      taskMarkdown({
        id: "t-1",
        title: "Newer microsecond",
        state: "todo",
        createdAt: "2026-11-29T01:00:00.000000Z",
        updatedAt: "2026-11-29T01:00:00.000003Z",
      }),
      "t-1",
    )!;

    assert.deepEqual(
      [a, b, c].toSorted(compareDashboardTasks).map((task) => task.id),
      ["t-1", "t-10", "t-2"],
    );
  });
});

describe("TaskDashboard", () => {
  it("requires filesystem:read authorization for the task board subscription", () => {
    assert.equal(
      requiredScopeForRpcMethod(TASK_DASHBOARD_WS_METHODS.subscribe),
      AuthFilesystemReadScope,
    );
  });

  it.effect("reports unconfigured when T3CODE_TASK_BOARD_DIR is unset", () =>
    Effect.gen(function* () {
      const dashboard = yield* TaskDashboard.TaskDashboard;
      assert.deepEqual(yield* dashboard.read, { configured: false, tasks: [] });
      const first = yield* dashboard.changes.pipe(Stream.take(1), Stream.runCollect);
      assert.deepEqual(first, [{ configured: false, tasks: [] }]);
    }).pipe(
      Effect.provide(
        TaskDashboard.makeLayer().pipe(
          Layer.provide(NodeServices.layer),
          Layer.provide(Layer.succeed(HostProcess.Environment, {})),
        ),
      ),
    ),
  );

  it.effect("expands a leading tilde in T3CODE_TASK_BOARD_DIR", () =>
    Effect.gen(function* () {
      const pathService = yield* Path.Path;
      assert.equal(
        TaskDashboard.resolveTaskBoardDir(
          {
            HOME: "/srv/example-home",
            [TaskDashboard.TASK_BOARD_DIR_ENV]: "~/tasks",
          },
          pathService,
          "/srv/fallback-home",
        ),
        pathService.resolve("/srv/example-home/tasks"),
      );
      assert.equal(
        TaskDashboard.resolveTaskBoardDir(
          {
            [TaskDashboard.TASK_BOARD_DIR_ENV]: "~/tasks",
          },
          pathService,
          "/srv/fallback-home",
        ),
        pathService.resolve("/srv/fallback-home/tasks"),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reads valid task files, ignores symlinks and malformed files, and handles missing dirs",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-task-dashboard-" });
        const tasksDir = pathService.join(root, "tasks");
        const dashboardLayer = TaskDashboard.makeLayer().pipe(
          Layer.provide(
            Layer.succeed(HostProcess.Environment, {
              [TaskDashboard.TASK_BOARD_DIR_ENV]: tasksDir,
            }),
          ),
        );

        const beforeDir = yield* Effect.gen(function* () {
          return yield* (yield* TaskDashboard.TaskDashboard).read;
        }).pipe(Effect.provide(dashboardLayer));
        assert.deepEqual(beforeDir, { configured: true, tasks: [] });

        yield* fileSystem.makeDirectory(tasksDir);
        yield* fileSystem.writeFileString(
          pathService.join(tasksDir, "t-1.md"),
          taskMarkdown({
            id: "t-1",
            title: "Active work",
            state: "in_progress",
            projects: ["alpha"],
            status: "Building parser",
            createdAt: "2026-11-29T01:00:00Z",
            updatedAt: "2026-11-29T02:00:00Z",
            body: "Details here.",
          }),
        );
        yield* fileSystem.writeFileString(pathService.join(tasksDir, "t-2.md"), "not valid");
        yield* fileSystem.writeFileString(pathService.join(tasksDir, "README.md"), "# ignore");
        yield* fileSystem.writeFileString(
          pathService.join(tasksDir, "t-4.md"),
          taskMarkdown({
            id: "t-4",
            title: "Oversized task",
            state: "todo",
            createdAt: "2026-11-29T01:00:00Z",
            updatedAt: "2026-11-29T03:30:00Z",
            body: "x".repeat(1_048_577),
          }),
        );
        const outside = pathService.join(root, "outside.md");
        yield* fileSystem.writeFileString(
          outside,
          taskMarkdown({
            id: "t-3",
            title: "Symlinked task",
            state: "todo",
            createdAt: "2026-11-29T01:00:00Z",
            updatedAt: "2026-11-29T03:00:00Z",
          }),
        );
        yield* fileSystem.symlink(outside, pathService.join(tasksDir, "t-3.md"));

        const snapshot = yield* Effect.gen(function* () {
          return yield* (yield* TaskDashboard.TaskDashboard).read;
        }).pipe(Effect.provide(dashboardLayer));

        assert.equal(snapshot.configured, true);
        assert.deepEqual(
          snapshot.tasks.map((task) => ({ id: task.id, title: task.title, status: task.status })),
          [{ id: "t-1", title: "Active work", status: "Building parser" }],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("suppresses duplicate snapshot emissions across unchanged poll ticks", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const tasksDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-task-dashboard-" });
      const dashboardLayer = TaskDashboard.makeLayer({
        pollInterval: Duration.millis(100),
      }).pipe(
        Layer.provide(
          Layer.succeed(HostProcess.Environment, {
            [TaskDashboard.TASK_BOARD_DIR_ENV]: tasksDir,
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const dashboard = yield* TaskDashboard.TaskDashboard;
        const sawInitial = yield* Deferred.make<void>();
        const collector = yield* dashboard.changes.pipe(
          Stream.tap(() => Deferred.succeed(sawInitial, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );

        yield* Deferred.await(sawInitial);
        // Advance through multiple unchanged poll intervals; none should emit a duplicate snapshot.
        yield* TestClock.adjust(Duration.millis(100));
        yield* TestClock.adjust(Duration.millis(100));
        yield* TestClock.adjust(Duration.millis(100));

        yield* fileSystem.writeFileString(
          pathService.join(tasksDir, "t-1.md"),
          taskMarkdown({
            id: "t-1",
            title: "Appears after idle polls",
            state: "todo",
            createdAt: "2026-11-29T01:00:00Z",
            updatedAt: "2026-11-29T04:00:00Z",
          }),
        );
        yield* TestClock.adjust(Duration.millis(100));

        const snapshots = yield* Fiber.join(collector);
        assert.equal(snapshots.length, 2);
        assert.deepEqual(snapshots[0], { configured: true, tasks: [] });
        assert.deepEqual(
          snapshots[1]?.tasks.map((task) => task.id),
          ["t-1"],
        );
      }).pipe(Effect.provide(dashboardLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("streams updates when task files are added or updated on disk", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const tasksDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-task-dashboard-" });
      const dashboardLayer = TaskDashboard.makeLayer({
        pollInterval: Duration.millis(150),
      }).pipe(
        Layer.provide(
          Layer.succeed(HostProcess.Environment, {
            [TaskDashboard.TASK_BOARD_DIR_ENV]: tasksDir,
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const dashboard = yield* TaskDashboard.TaskDashboard;
        const sawInitial = yield* Deferred.make<void>();
        const collector = yield* dashboard.changes.pipe(
          Stream.tap(() => Deferred.succeed(sawInitial, undefined)),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );

        yield* Deferred.await(sawInitial);

        const tmpPath = pathService.join(tasksDir, ".t-1.tmp");
        const finalPath = pathService.join(tasksDir, "t-1.md");
        yield* fileSystem.writeFileString(
          tmpPath,
          taskMarkdown({
            id: "t-1",
            title: "Need user decision",
            state: "blocked",
            projects: ["core"],
            ask: "Approve the rollout?",
            createdAt: "2026-11-29T01:00:00Z",
            updatedAt: "2026-11-29T04:00:00Z",
          }),
        );
        yield* fileSystem.rename(tmpPath, finalPath);

        const snapshots = yield* Fiber.join(collector);
        assert.equal(snapshots.length, 2);
        assert.deepEqual(snapshots[0], { configured: true, tasks: [] });
        assert.deepEqual(
          snapshots[1]?.tasks.map((task) => ({ id: task.id, state: task.state, ask: task.ask })),
          [{ id: "t-1", state: "blocked", ask: "Approve the rollout?" }],
        );
      }).pipe(Effect.provide(dashboardLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
