// oxlint-disable effecttsgo/node-builtin-import -- lstat proves no managed component is a link.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as ProfilePaths from "../../provider/acp/AntigravityProfilePaths.ts";

export type AntigravityAppFolder = "antigravity-acp" | "antigravity-cli";

export interface AntigravityStateLocation {
  readonly root: string;
  readonly appFolder: AntigravityAppFolder;
}

/** T3's managed profile directory, or the state folder of the runtime that ran the session. */
export type AntigravityProfile = string | AntigravityStateLocation;

/**
 * Resolves the canonical `brain` or `conversations` directory for a state root. Managed profiles
 * reject links from the profile root down; user CLI installs permit user links at or above the
 * container while callers keep link checks strict below it.
 */
export async function antigravityStateContainer(
  loc: AntigravityStateLocation,
  subdir: "brain" | "conversations",
): Promise<string | undefined> {
  if (loc.appFolder === "antigravity-acp") {
    const profileRoot = await ProfilePaths.antigravityProfileRoot(loc.root);
    if (profileRoot === undefined) return undefined;
    return (
      await ProfilePaths.antigravityManagedPath(
        profileRoot,
        ["antigravity-acp", subdir],
        "directory",
      )
    )?.path;
  }
  const resolved = await NodeFSP.realpath(NodePath.join(loc.root, "antigravity-cli", subdir)).catch(
    () => undefined,
  );
  if (resolved === undefined) return undefined;
  const info = await NodeFSP.lstat(resolved).catch(() => undefined);
  return info?.isDirectory() ? resolved : undefined;
}

export function antigravityConversationSegments(
  location: AntigravityProfile,
  managedSegments: ReadonlyArray<string>,
  file: string,
): ReadonlyArray<string> {
  return typeof location === "string" || location.appFolder === "antigravity-acp"
    ? [...managedSegments, file]
    : [file];
}

export async function resolveAntigravityConversationRoot(
  location: AntigravityProfile,
  managedSegments: ReadonlyArray<string>,
): Promise<string | undefined> {
  if (typeof location !== "string" && location.appFolder === "antigravity-cli") {
    return antigravityStateContainer(location, "conversations");
  }
  const root = await ProfilePaths.antigravityProfileRoot(
    typeof location === "string" ? location : location.root,
  );
  if (root === undefined) return undefined;
  return (await ProfilePaths.antigravityManagedPath(root, managedSegments, "directory")) ===
    undefined
    ? undefined
    : root;
}

/** Upstream's helper of the same name, for either kind of state folder. */
export async function antigravityProfileRoot(
  profile: AntigravityProfile,
): Promise<AntigravityStateLocation | undefined> {
  if (typeof profile !== "string" && profile.appFolder === "antigravity-cli") return profile;
  const root = await ProfilePaths.antigravityProfileRoot(
    typeof profile === "string" ? profile : profile.root,
  );
  return root === undefined ? undefined : { root, appFolder: "antigravity-acp" };
}

/** Upstream's helper of the same name. `segments` always spell the managed profile's layout. */
export async function antigravityManagedPath(
  location: AntigravityStateLocation,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
) {
  if (location.appFolder === "antigravity-acp") {
    return ProfilePaths.antigravityManagedPath(location.root, segments, kind);
  }
  const [, subdir, ...rest] = segments;
  if (subdir !== "brain" && subdir !== "conversations") return undefined;
  const container = await antigravityStateContainer(location, subdir);
  return container === undefined
    ? undefined
    : ProfilePaths.antigravityManagedPath(container, rest, kind);
}
