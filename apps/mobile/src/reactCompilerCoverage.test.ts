import * as NodeFS from "node:fs";
<<<<<<< 987a6259e56d0d3a1b678af93bd874ee4797c7e2
import * as NodeModule from "node:module";
=======
>>>>>>> f6e88cec570e68c61ae2a178e55cf62408adc2e8
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
<<<<<<< 987a6259e56d0d3a1b678af93bd874ee4797c7e2
=======

import {
  compileLikeMetro,
  compilerBailouts,
  type CompilerWorkerData,
  type CompilerWorkerMessage,
  mobileRoot,
  requireFromMobile,
} from "./reactCompilerCoverage.worker.mts";
>>>>>>> f6e88cec570e68c61ae2a178e55cf62408adc2e8

const metroConfig: Promise<{ transformer: { babelTransformerPath: string } }> =
  requireFromMobile("./metro.config.js");

// Remove bailout entries and manual memoization when compilation starts; this check rejects stale entries.
const KNOWN_BAILOUTS: Record<string, string> = {
  "src/components/ui/Menu.tsx": "ref read during render",
  "src/features/diffs/nativeReviewDiffSurface.ts": "ref read during render",
  "src/features/home/thread-swipe-actions.tsx": "ref read during render",
  "src/features/threads/ThreadArrangementSheet.tsx": "ref read during render",
  "src/features/voice-input/useVoiceInputController.ts": "ref read during render",
  "src/native/T3ComposerEditor.ios.tsx": "ref read during render",
  "src/native/T3ComposerEditor.native.tsx": "ref read during render",
};

const sourceFiles = NodeFS.readdirSync(NodePath.join(mobileRoot, "src"), { recursive: true })
  .map(String)
  .filter((file) => /\.tsx?$/.test(file) && !/\.(test\.tsx?|d\.ts)$/.test(file))
  .map((file) => `src/${file.split(NodePath.sep).join("/")}`)
  .sort();

const MAX_WORKERS = 8;
// Loading Babel in a thread costs more than compiling a few files here.
const MIN_POOL_FILES = 8;

function startCompilerPool(files: readonly string[]) {
  const results = new Map(
    files.map((file) => [file, Promise.withResolvers<readonly string[]>()] as const),
  );
  // Each test awaits its own file later; until then a rejection is not unhandled.
  for (const { promise } of results.values()) promise.catch(() => {});
  const rejectPending = (error: unknown) => {
    for (const { reject } of results.values()) reject(error);
  };

<<<<<<< 987a6259e56d0d3a1b678af93bd874ee4797c7e2
// Runs Metro's exact babel.config.js + babel-preset-expo + metroCaller pipeline across worker threads.
const COMPILER_WORKER_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const { parentPort, workerData } = require("node:worker_threads");

const { mobileRoot, metroCaller } = workerData;
const req = createRequire(path.join(mobileRoot, "package.json"));
const babel = req("@babel/core");
const babelConfig = req("./babel.config.js")({ cache: () => {} });

let activeEvents = null;
const presets = babelConfig.presets.map(([name, options]) =>
  name === "babel-preset-expo"
    ? [
        req.resolve(name),
        {
          ...options,
          "react-compiler": {
            logger: {
              logEvent: (_, event) => {
                if (activeEvents) activeEvents.push(event);
              },
            },
          },
        },
      ]
    : [name, options],
);

const loadOptionsFor = (sampleFile) =>
  babel.loadOptions({
    babelrc: false,
    configFile: false,
    cwd: mobileRoot,
    filename: path.join(mobileRoot, sampleFile),
    plugins: babelConfig.plugins,
    presets,
    caller: metroCaller,
    code: false,
  });

const optionsTs = loadOptionsFor("src/index.ts");
const optionsTsx = loadOptionsFor("src/index.tsx");

parentPort.on("message", ({ id, files }) => {
  try {
    const results = [];
    for (const file of files) {
      const events = [];
      activeEvents = events;
      const abs = path.join(mobileRoot, file);
      const baseOptions = file.endsWith(".tsx") ? optionsTsx : optionsTs;
      babel.transformSync(fs.readFileSync(abs, "utf8"), {
        ...baseOptions,
        filename: abs,
      });
      const bailouts = events
        .filter((event) => event.kind === "CompileError" || event.kind === "CompileSkip")
        .map(
          (event) =>
            \`line \${(event.detail?.options?.loc ?? event.detail?.options?.details?.[0]?.loc)?.start?.line ?? "?"}: \${event.detail?.options?.category ?? event.kind} \${event.detail?.options?.reason ?? ""}\`,
        );
      results.push([file, bailouts]);
    }
    parentPort.postMessage({ id, results });
  } catch (error) {
    parentPort.postMessage({
      id,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
  } finally {
    activeEvents = null;
  }
});
`;

interface CompilerWorkerPool {
  readonly runBatch: (
    files: ReadonlyArray<string>,
  ) => Promise<ReadonlyMap<string, ReadonlyArray<string>>>;
  readonly close: () => Promise<void>;
=======
  const workerData: CompilerWorkerData = {
    kind: "react-compiler-coverage",
    files,
    nextIndex: new Int32Array(new SharedArrayBuffer(4)),
  };
  let running = Math.min(MAX_WORKERS, NodeOS.availableParallelism());
  const workers = Array.from({ length: running }, () => {
    const worker = new NodeWorkerThreads.Worker(
      NodePath.join(import.meta.dirname, "reactCompilerCoverage.worker.mts"),
      { workerData },
    );
    worker.on("message", (message: CompilerWorkerMessage) => {
      const result = results.get(message.file);
      if ("error" in message) result?.reject(message.error);
      else result?.resolve(message.bailouts);
    });
    worker.once("error", rejectPending);
    worker.once("exit", (code) => {
      running -= 1;
      if (code !== 0 || running === 0) {
        rejectPending(new Error(`React Compiler worker exited with code ${code}`));
      }
    });
    return worker;
  });

  return {
    bailouts: (file: string) => results.get(file)?.promise,
    terminate: () => Promise.all(workers.map((worker) => worker.terminate())),
  };
>>>>>>> f6e88cec570e68c61ae2a178e55cf62408adc2e8
}

function createCompilerWorkerPool(): CompilerWorkerPool {
  const workerCount = Math.max(1, Math.min(4, NodeOS.availableParallelism()));
  const spawnWorker = () =>
    new NodeWorkerThreads.Worker(COMPILER_WORKER_SCRIPT, {
      eval: true,
      workerData: { mobileRoot, metroCaller },
    });
  const workers = Array.from({ length: workerCount }, spawnWorker);
  const exited = new WeakSet<NodeWorkerThreads.Worker>();
  for (const worker of workers) {
    worker.once("exit", () => {
      exited.add(worker);
    });
  }
  let nextId = 1;

  return {
    runBatch: async (files) => {
      const slices: Array<Array<string>> = Array.from({ length: workers.length }, () => []);
      for (let index = 0; index < files.length; index += 1) {
        slices[index % workers.length]!.push(files[index]!);
      }
      const settled = await Promise.all(
        slices.map((slice, index) => {
          if (slice.length === 0) return Promise.resolve<Array<[string, Array<string>]>>([]);
          if (exited.has(workers[index]!)) {
            const replacement = spawnWorker();
            replacement.once("exit", () => {
              exited.add(replacement);
            });
            workers[index] = replacement;
          }
          const worker = workers[index]!;
          const id = nextId++;
          return new Promise<Array<[string, Array<string>]>>((resolve, reject) => {
            const onMessage = (msg: {
              id: number;
              results?: Array<[string, Array<string>]>;
              error?: string;
            }) => {
              if (msg.id !== id) return;
              cleanup();
              if (msg.error !== undefined) {
                reject(new Error(`React Compiler worker failed: ${msg.error}`));
              } else {
                resolve(msg.results ?? []);
              }
            };
            const onError = (error: Error) => {
              cleanup();
              reject(error);
            };
            const onExit = (code: number) => {
              cleanup();
              reject(new Error(`React Compiler worker exited with code ${code}`));
            };
            const cleanup = () => {
              worker.off("message", onMessage);
              worker.off("error", onError);
              worker.off("exit", onExit);
            };
            worker.on("message", onMessage);
            worker.once("error", onError);
            worker.once("exit", onExit);
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker_threads Worker.postMessage has no targetOrigin
            worker.postMessage({ id, files: slice });
          });
        }),
      );
      return new Map(settled.flat());
    },
    close: async () => {
      await Promise.all(workers.map((worker) => worker.terminate()));
    },
  };
}

const COMPILER_BATCH_COUNT = 8;
const sourceFileBatches: ReadonlyArray<ReadonlyArray<string>> = (() => {
  const batches: Array<Array<string>> = Array.from({ length: COMPILER_BATCH_COUNT }, () => []);
  for (let index = 0; index < sourceFiles.length; index += 1) {
    batches[index % COMPILER_BATCH_COUNT]!.push(sourceFiles[index]!);
  }
  return batches.filter((batch) => batch.length > 0);
})();

interface AstNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

const isAstNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && "type" in value && typeof value.type === "string";

function walkAst(
  value: unknown,
  visit: (node: AstNode, ancestors: readonly AstNode[]) => void,
  ancestors: readonly AstNode[] = [],
) {
  if (typeof value !== "object" || value === null) return;
  const node = isAstNode(value) ? value : null;
  if (node) visit(node, ancestors);
  const childAncestors = node ? [...ancestors, node] : ancestors;
  for (const child of Object.values(value)) walkAst(child, visit, childAncestors);
}

// For each call to `callee`, whether it runs only on the cache-miss branch of
// an `if ($[n] !== dep)` block rather than on every render.
function compilerCachedCalls(file: string, callee: string): boolean[] {
  const result = compileLikeMetro(file, { ast: true });
  const cached: boolean[] = [];
  if (typeof result !== "object" || result === null || !("ast" in result)) return cached;
  walkAst(result.ast, (node, ancestors) => {
    if (node.type !== "CallExpression" || !isAstNode(node.callee)) return;
    if (node.callee.type !== "Identifier" || node.callee.name !== callee) return;
    cached.push(
      ancestors.some(
        (ancestor, index) =>
          ancestor.type === "IfStatement" &&
          ancestors[index + 1] === ancestor.consequent &&
          JSON.stringify(ancestor.test).includes('"name":"$"'),
      ),
    );
  });
  return cached;
}

describe("React Compiler coverage", () => {
  let pool: CompilerWorkerPool | undefined;

  beforeAll(() => {
    pool = createCompilerWorkerPool();
  });

  afterAll(async () => {
    await pool?.close();
    pool = undefined;
  });

  it("Metro's transformer applies the compiler", async () => {
    const { transformer } = await metroConfig;
    const metroTransformer = requireFromMobile(transformer.babelTransformerPath);
    const filename = NodePath.join(
      mobileRoot,
      "src/features/archive/ArchivedThreadsRouteScreen.tsx",
    );
    const transformed = (reactCompiler: string) => {
      const { ast } = metroTransformer.transform({
        filename,
        src: NodeFS.readFileSync(filename, "utf8"),
        plugins: [],
        options: {
          dev: false,
          hot: false,
          platform: "ios",
          projectRoot: mobileRoot,
          type: "module",
          enableBabelRCLookup: false,
          experimentalImportSupport: false,
          customTransformOptions: { reactCompiler, routerRoot: "app" },
        },
      });
      return JSON.stringify(ast.program.body);
    };
    expect(transformed("true")).toContain("react/compiler-runtime");
    expect(transformed("false")).not.toContain("react/compiler-runtime");
  });

<<<<<<< 987a6259e56d0d3a1b678af93bd874ee4797c7e2
  it.each(sourceFileBatches.map((files, index) => [index + 1, files] as const))(
    "compiles mobile source batch %i",
    async (_batchIndex, files) => {
      const bailoutsByFile = await pool!.runBatch(files);
      const unexpectedBailouts: Record<string, ReadonlyArray<string>> = {};
      const staleKnownBailouts: Array<string> = [];
      for (const file of files) {
        const bailouts = bailoutsByFile.get(file) ?? [];
        if (file in KNOWN_BAILOUTS) {
          if (bailouts.length === 0) staleKnownBailouts.push(file);
        } else if (bailouts.length > 0) {
          unexpectedBailouts[file] = bailouts;
        }
      }
      expect(
        staleKnownBailouts,
        "Files in KNOWN_BAILOUTS now compile; remove them from KNOWN_BAILOUTS",
      ).toEqual([]);
      expect(unexpectedBailouts).toEqual({});
    },
  );
=======
  describe("source files", () => {
    let pool: ReturnType<typeof startCompilerPool> | undefined;

    // `vp run check:changed` filters to the changed files, so pool only the selected ones.
    // oxlint-disable-next-line no-empty-pattern -- Vitest requires destructuring the first argument.
    beforeAll(({}, suite) => {
      const files = suite.tasks
        .filter((task) => task.mode === "run")
        .map((task) => task.name.slice("compiles ".length));
      if (files.length >= MIN_POOL_FILES) pool = startCompilerPool(files);
    });

    afterAll(async () => {
      await pool?.terminate();
    });

    it.each(sourceFiles)("compiles %s", async (file) => {
      const bailouts = await (pool ? pool.bailouts(file) : compilerBailouts(file));
      if (file in KNOWN_BAILOUTS) {
        expect(bailouts, `${file} compiles now; remove it from KNOWN_BAILOUTS`).not.toEqual([]);
      } else {
        expect(bailouts).toEqual([]);
      }
    });
  });
>>>>>>> f6e88cec570e68c61ae2a178e55cf62408adc2e8

  // The compiler once silently dropped this cache, so every
  // ThreadFeed render rebuilt the feed and handed LegendList a new data array.
  it("caches the thread feed derivation", () => {
    expect(
      compilerCachedCalls("src/features/threads/ThreadFeed.tsx", "deriveThreadFeedPresentation"),
    ).toEqual([true]);
  });

  // The compiler once silently dropped these caches, so the new-task context
  // value changed on every provider render and re-rendered every consumer.
  it("caches the new-task model options and host environments", () => {
    const file = "src/features/threads/new-task-flow-provider.tsx";
    expect(compilerCachedCalls(file, "buildModelOptions")).toEqual([true]);
    expect(compilerCachedCalls(file, "repositoryGroupingKeyOf")).toEqual([true, true]);
  });

  // An uncached registration would re-register the workspace inspector on every render.
  it("registers the workspace inspector only when its renderer changes", () => {
    expect(
      compilerCachedCalls(
        "src/features/layout/AdaptiveWorkspaceLayout.tsx",
        "registerWorkspaceInspector",
      ),
    ).toEqual([true]);
  });

  it("lists only files that exist", () => {
    expect(Object.keys(KNOWN_BAILOUTS).filter((file) => !sourceFiles.includes(file))).toEqual([]);
  });
});
