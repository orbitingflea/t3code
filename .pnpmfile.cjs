const fs = require("node:fs");
const path = require("node:path");

// Our forks ship as tarballs in apps/mobile/deps and apps/web/deps. A pnpm patch on one is a
// second source of truth that the next tarball silently drops, so changes go to the fork (see
// the README beside each tarball).
const FORK_APPS = ["apps/mobile", "apps/web"];

function forkTarballPatches(patchedDependencies) {
  if (!patchedDependencies) return [];
  const forks = FORK_APPS.flatMap((app) => {
    const manifestPath = path.join(__dirname, app, "package.json");
    // Release staging installs a partial workspace without every app.
    if (!fs.existsSync(manifestPath)) return [];
    const { dependencies = {} } = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return Object.keys(dependencies).filter((name) =>
      String(dependencies[name]).startsWith("file:deps/"),
    );
  });
  return Object.keys(patchedDependencies).filter((key) =>
    forks.some((name) => key === name || key.startsWith(`${name}@`)),
  );
}

// A Linux worktree links packages from the store's shared copies, so worktrees with the same
// dependencies share one install. Only linked worktrees have a `.git` file; clones, CI and release
// staging keep their own copies. PNPM_CONFIG_VIRTUAL_STORE_TYPE=project opts out, and a worktree
// that has its own copies keeps them. pnpm hides both facts from the hook, so read them here.
function sharesPackages({ env, platform }) {
  if (platform !== "linux" || env.PNPM_CONFIG_VIRTUAL_STORE_TYPE) return false;
  if (!fs.statSync(path.join(__dirname, ".git"), { throwIfNoEntry: false })?.isFile()) return false;
  const installed = path.join(__dirname, "node_modules/.modules.yaml");
  return (
    !fs.existsSync(installed) ||
    JSON.parse(fs.readFileSync(installed, "utf8")).virtualStoreDir !== ".pnpm"
  );
}

module.exports = {
  hooks: {
    updateConfig(config) {
      const forkPatches = forkTarballPatches(config.patchedDependencies);
      if (forkPatches.length > 0) {
        throw new Error(
          `pnpm-workspace.yaml patches ${forkPatches.join(", ")}, which ships as a fork tarball in ` +
            "an app's deps directory. Change the fork and replace the tarball instead (deps/README.md).",
        );
      }
      if (sharesPackages(process)) return { ...config, virtualStoreType: "global" };
      // Windows installs need Linux x64 glibc binaries because WSL shares node_modules.
      // Keep other platforms native; release scripts set their own architectures.
      // oxlint-disable-next-line t3code/no-global-process-runtime -- pnpm loads this file before any Effect runtime exists.
      if (process.platform !== "win32") return config;
      return {
        ...config,
        supportedArchitectures: {
          os: ["current", "linux"],
          cpu: ["current", "x64"],
          libc: ["current", "glibc"],
        },
      };
    },
  },
};
