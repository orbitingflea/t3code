import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const REPO_ROOT = `${import.meta.dirname}/..`;
const CONFIG_PATH = `${REPO_ROOT}/.dependency-cruiser.mjs`;
const DEPCRUISE_CLI = `${REPO_ROOT}/node_modules/dependency-cruiser/bin/dependency-cruiser.mjs`;

interface CruiseViolation {
  readonly from: string;
  readonly to: string;
  readonly rule: {
    readonly name: string;
    readonly severity: string;
  };
}

interface CruiseResult {
  readonly summary: {
    readonly error: number;
    readonly advisedExitCode: number;
    readonly violations: ReadonlyArray<CruiseViolation>;
  };
}

const runDepcruise = Effect.fn("test.archBoundaries.runDepcruise")(function* (
  cwd: string,
  targets: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      "node",
      [DEPCRUISE_CLI, "--config", CONFIG_PATH, "--output-type", "json", ...targets],
      { cwd },
    ),
  );
  const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
    stream.pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (left, right) => left + right,
      ),
    );
  const [stdout, stderr, code] = yield* Effect.all(
    [collect(child.stdout), collect(child.stderr), child.exitCode],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, code };
}, Effect.scoped);

const writeFixtureFiles = Effect.fn("test.archBoundaries.writeFixtureFiles")(function* (
  root: string,
  files: Record<string, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(root, "apps/web"), { recursive: true });
  yield* fs.writeFileString(
    path.join(root, "apps/web/tsconfig.json"),
    JSON.stringify({ compilerOptions: { paths: { "~/*": ["./src/*"] } } }),
  );
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    yield* fs.makeDirectory(path.dirname(absolute), { recursive: true });
    yield* fs.writeFileString(absolute, content);
  }
});

describe("dependency-cruiser architecture boundaries", () => {
  it.live("accepts valid layered dependencies across workspace tiers", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-arch-valid-" });
      yield* writeFixtureFiles(root, {
        "packages/contracts/src/ids.ts": "export type ThreadId = string;\n",
        "packages/message-line/src/index.ts": "export const stepLine = () => 0;\n",
        "packages/shared/src/util.ts":
          'import type { ThreadId } from "../../contracts/src/ids.ts";\nexport const id = (x: ThreadId) => x;\n',
        "packages/provider-core/src/server/host.ts":
          'import { id } from "../../../shared/src/util.ts";\nexport const hostId = () => id("h");\n',
        "packages/client-runtime/src/errors/base.ts":
          "export class RuntimeError extends Error {}\n",
        "packages/client-runtime/src/rpc/client.ts":
          'import { RuntimeError } from "../errors/base.ts";\nexport const err = () => new RuntimeError();\n',
        "apps/server/src/orchestration-v2/MessageLine.ts":
          'import { stepLine } from "../../../../packages/message-line/src/index.ts";\nexport const run = () => stepLine();\n',
        "apps/web/src/rpc/atomRegistry.ts":
          'import { err } from "../../../../packages/client-runtime/src/rpc/client.ts";\nexport const makeErr = () => err();\n',
        "apps/web/src/lib/utils.ts": "export const cn = (x: string) => x;\n",
        "apps/web/src/components/ui/button.tsx":
          'import { cn } from "~/lib/utils.ts";\nexport const Button = () => cn("btn");\n',
      });

      const result = yield* runDepcruise(root, ["packages", "apps"]);
      assert.strictEqual(result.code, 0, result.stderr || result.stdout);
      const parsed = JSON.parse(result.stdout) as CruiseResult;
      assert.deepStrictEqual(parsed.summary.violations, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("flags representative violations across layering and single-owner rules", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-arch-invalid-" });
      yield* writeFixtureFiles(root, {
        ".repos/effect/index.ts": "export const effectRef = 1;\n",
        "node_modules/react/package.json": '{"name":"react","main":"index.js"}\n',
        "node_modules/react/index.js": "module.exports = {};\n",
        "packages/contracts/src/bad.ts":
          'import * as fs from "node:fs";\nimport { a } from "../../shared/src/a.ts";\nimport { effectRef } from "../../../.repos/effect/index.ts";\nexport const x = [fs, a, effectRef];\n',
        "packages/message-line/src/index.ts": "export const step = () => 1;\n",
        "packages/shared/src/a.ts":
          'import { b } from "./b.ts";\nimport { core } from "../../provider-core/src/server/core.ts";\nexport const a = [b, core];\n',
        "packages/shared/src/b.ts": 'import { a } from "./a.ts";\nexport const b = () => a;\n',
        "packages/provider-core/src/server/core.ts":
          'import { ws } from "../../../../apps/server/src/ws.ts";\nexport const core = ws;\n',
        "packages/provider-cursor/src/server.ts": "export const s = 1;\n",
        "packages/provider-cursor/src/client.ts":
          'import { s } from "./server.ts";\nimport { pi } from "../../provider-pi/src/server.ts";\nexport const c = [s, pi];\n',
        "packages/provider-pi/src/server.ts": "export const pi = 1;\n",
        "packages/client-runtime/src/badRuntime.ts":
          'import * as path from "node:path";\nimport React from "react";\nimport { s } from "../../provider-cursor/src/server.ts";\nexport const bad = [path, React, s];\n',
        "apps/desktop/src/backend/main.ts": "export const main = 1;\n",
        "apps/desktop/src/preload.ts":
          'import { main } from "./backend/main.ts";\nexport const p = main;\n',
        "apps/server/src/ws.ts": "export const ws = 1;\n",
        "apps/server/src/mcp/tool.ts":
          'import { step } from "../../../../packages/message-line/src/index.ts";\nexport const t = step;\n',
        "apps/server/src/persistence/repo.ts":
          'import { t } from "../mcp/tool.ts";\nexport const r = t;\n',
        "apps/server/src/policy/rule.ts":
          'import { ws } from "../ws.ts";\nexport const rule = ws;\n',
        "apps/server/src/orchestration-v2/orch.ts":
          'import { ws } from "../ws.ts";\nexport const o = ws;\n',
        "apps/web/src/routes/home.ts": "export const home = 1;\n",
        "apps/web/src/components/chat/ChatView.ts":
          'import { home } from "~/routes/home.ts";\nexport const view = home;\n',
        "apps/web/src/components/ui/button.tsx":
          'import { view } from "~/components/chat/ChatView.ts";\nexport const btn = view;\n',
        "apps/web/src/state/badState.ts":
          'import { main } from "../../../desktop/src/backend/main.ts";\nimport { s } from "../../../../packages/provider-cursor/src/server.ts";\nexport const bad = [main, s];\n',
      });

      const result = yield* runDepcruise(root, ["packages", "apps"]);
      assert.strictEqual(result.code, 0, result.stderr || result.stdout);
      const parsed = JSON.parse(result.stdout) as CruiseResult;
      assert.isAbove(parsed.summary.error, 0);
      assert.isAbove(parsed.summary.advisedExitCode, 0);
      const rules = new Set(parsed.summary.violations.map((v) => v.rule.name));

      const expectedRules = [
        "no-vendored-repos-imports",
        "layer0-zero-workspace-deps",
        "contracts-no-node-builtins",
        "shared-only-depends-on-contracts",
        "no-circular-in-clean-packages",
        "no-packages-importing-apps",
        "no-sibling-provider-adapter-imports",
        "no-server-code-in-client-or-shared-adapter-subpaths",
        "client-runtime-no-server-modules",
        "client-runtime-platform-agnostic",
        "client-runtime-no-node-builtins",
        "client-apps-no-server-modules",
        "no-cross-app-imports",
        "desktop-preload-no-main-process-modules",
        "server-domain-no-entrypoint-imports",
        "server-persistence-no-upper-layers",
        "server-policy-no-upper-layers",
        "server-orchestration-no-transport-entrypoints",
        "web-ui-primitives-no-feature-imports",
        "web-components-no-route-imports",
        "rattle-message-line-single-owner",
      ];

      for (const expected of expectedRules) {
        assert.isTrue(
          rules.has(expected),
          `Expected rule "${expected}" to fire. Fired rules: ${[...rules].sort().join(", ")}`,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
