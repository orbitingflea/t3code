const fs = require("node:fs");
const path = require("node:path");

const OWN_WORKTREE_PACKAGES_MESSAGE =
  "Native builds need this worktree's own package copies. Run PNPM_CONFIG_VIRTUAL_STORE_TYPE=project node scripts/setup-worktree.ts, then retry.";

function isPathInsideWorktree(realRepoRoot, realTargetPath, pathApi = path) {
  const relative = pathApi.relative(realRepoRoot, realTargetPath);
  return (
    relative !== ".." && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative)
  );
}

function assertOwnWorktreePackages(appRoot, repoRoot = path.resolve(appRoot, "../..")) {
  const realRepo = fs.realpathSync(repoRoot);
  const realExpo = fs.realpathSync(path.join(appRoot, "node_modules", "expo"));
  if (!isPathInsideWorktree(realRepo, realExpo)) {
    throw new Error(OWN_WORKTREE_PACKAGES_MESSAGE);
  }
}

module.exports = {
  OWN_WORKTREE_PACKAGES_MESSAGE,
  isPathInsideWorktree,
  assertOwnWorktreePackages,
};
