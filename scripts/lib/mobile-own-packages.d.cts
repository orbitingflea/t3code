export const OWN_WORKTREE_PACKAGES_MESSAGE: string;

export function isPathInsideWorktree(
  realRepoRoot: string,
  realTargetPath: string,
  pathApi?: {
    readonly relative: (from: string, to: string) => string;
    readonly isAbsolute: (path: string) => boolean;
    readonly sep: string;
  },
): boolean;

export function assertOwnWorktreePackages(appRoot: string, repoRoot?: string): void;
