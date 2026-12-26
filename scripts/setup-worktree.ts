// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- runs before dependencies are installed, so only Node built-ins exist.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

const ENV_FILES = [".env", NodePath.join("infra", "relay", ".env")];

const worktree = NodePath.dirname(import.meta.dirname);

// T3 runs setup in the background while agents start, so a second run waits here for the first.
// The transaction is only a lock: the OS drops it when this process ends, however it ends.
// Whether dependencies are current is pnpm's to say, never this file's.
NodeFS.mkdirSync(NodePath.join(worktree, ".t3"), { recursive: true });
const lock = new NodeSqlite.DatabaseSync(NodePath.join(worktree, ".t3", "setup.lock"), {
  timeout: 60 * 60 * 1000,
});
lock.exec("BEGIN EXCLUSIVE");

// Vite+ keeps its managed pnpm off PATH across single-root and split platform layouts.
const { packageManager } = JSON.parse(
  NodeFS.readFileSync(NodePath.join(worktree, "package.json"), "utf8"),
) as { packageManager: string };
const pnpmVersion = packageManager.replace(/^pnpm@/, "").replace(/\+.*$/, "");
process.env.PATH = [process.env.PATH, ...vitePlusPnpmBins(pnpmVersion)]
  .filter(Boolean)
  .join(NodePath.delimiter);

const succeeds = (command: string) =>
  NodeChildProcess.spawnSync(command, { cwd: worktree, shell: true, stdio: "ignore" }).status === 0;

// pnpm compares the manifests and lockfile with its last install. A repeat install would rescan
// every package instead: the mobile app's `file:` folders turn off pnpm's own fast path.
if (succeeds("pnpm --config.verify-deps-before-run=error exec node --version")) {
  process.stdout.write("Dependencies are up to date.\n");
} else {
  await installDependencies();
}

// T3 names the main checkout for the setup action; a run by hand asks git.
const projectRoot =
  process.env.T3CODE_PROJECT_ROOT ??
  NodePath.dirname(
    NodeChildProcess.execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: worktree, encoding: "utf8" },
    ).trim(),
  );

// Worktrees link main-checkout env files; replace only symlinks so real files always survive.
for (const file of ENV_FILES) {
  const source = NodePath.join(projectRoot, file);
  const sourceStat = NodeFS.lstatSync(source, { throwIfNoEntry: false });
  if (!sourceStat) continue;
  if (!sourceStat.isFile()) {
    process.stderr.write(`Skipping ${file}: ${source} is not a regular file.\n`);
    continue;
  }
  const target = NodePath.join(worktree, file);
  const existing = NodeFS.lstatSync(target, { throwIfNoEntry: false });
  if (existing && !existing.isSymbolicLink()) continue;
  if (existing) NodeFS.rmSync(target);
  NodeFS.symlinkSync(source, target);
}

lock.close();

function vitePlusPnpmBins(version: string): ReadonlyArray<string> {
  const home = NodeOS.homedir();
  const absolute = (value: string | undefined) =>
    value && NodePath.isAbsolute(value) ? value : undefined;

  const vpHome = absolute(process.env.VP_HOME);
  const dataDirs = vpHome
    ? [vpHome]
    : [
        absolute(process.env.VP_DATA_DIR),
        process.platform === "win32"
          ? NodePath.join(
              absolute(process.env.LOCALAPPDATA) ?? NodePath.join(home, "AppData", "Local"),
              "vite-plus",
              "data",
            )
          : NodePath.join(
              absolute(process.env.XDG_DATA_HOME) ?? NodePath.join(home, ".local", "share"),
              "vite-plus",
            ),
        NodePath.join(home, ".vite-plus"),
      ].filter((dir): dir is string => dir !== undefined);

  return [
    ...new Set(
      dataDirs.map((dir) => NodePath.join(dir, "package_manager", "pnpm", version, "pnpm", "bin")),
    ),
  ];
}

async function installDependencies() {
  // Use the shell for Windows vp shims. Unattended installs need pnpm's confirmation
  // flag and closed stdin so other prompts fail. A stale lockfile must fail, not be rewritten.
  const command = succeeds("vp --version")
    ? "vp i --frozen-lockfile -- --yes"
    : "pnpm i --frozen-lockfile --yes";
  const install = NodeChildProcess.spawn(command, {
    cwd: worktree,
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  install.stdout.pipe(process.stdout);
  install.stderr.pipe(process.stderr);
  // A cancelled setup keeps the lock until the install output closes. Any child the shell leaves
  // behind holds that output open, so nobody else installs while it can still write node_modules.
  let cancelled = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      cancelled = true;
      install.kill(signal);
    });
  }
  const status = await new Promise<number | null>((resolve) => install.on("close", resolve));
  if (status !== 0 || cancelled) process.exit(status || 1);

  // pnpm cannot clone or hardlink across filesystems, so a store on another
  // device silently turns every worktree install into a full copy.
  const nodeModules = NodePath.join(worktree, "node_modules");
  const { storeDir, virtualStoreDir } = JSON.parse(
    NodeFS.readFileSync(NodePath.join(nodeModules, ".modules.yaml"), "utf8"),
  ) as { storeDir: string; virtualStoreDir: string };
  if (
    NodeFS.statSync(storeDir).dev !==
    NodeFS.statSync(NodePath.resolve(nodeModules, virtualStoreDir)).dev
  ) {
    process.stderr.write(
      [
        "",
        "WARNING: the pnpm store is on a different filesystem than this worktree.",
        `  store:    ${storeDir}`,
        `  worktree: ${worktree}`,
        "pnpm cannot hardlink or clone across filesystems, so it copied every package into node_modules.",
        "Fix: put the store on the worktree's filesystem, for example:",
        `  pnpm config set store-dir ${JSON.stringify(NodePath.join(NodePath.dirname(worktree), ".pnpm-store"))} --global`,
        "",
        "",
      ].join("\n"),
    );
  }
}
