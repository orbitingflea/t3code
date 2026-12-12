// oxlint-disable effecttsgo/node-builtin-import -- lstat proves no managed component is a link.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  antigravityManagedPath,
  antigravityProfileRoot,
} from "../../provider/acp/AntigravityProfilePaths.ts";

export type AntigravityAppFolder = "antigravity-acp" | "antigravity-cli";

export interface AntigravityStateLocation {
  readonly root: string;
  readonly appFolder: AntigravityAppFolder;
}

export type AntigravityStateInput =
  | { readonly profileDirectory: string; readonly state?: undefined }
  | { readonly state: AntigravityStateLocation; readonly profileDirectory?: undefined };

export type AntigravityStateOf<T> = AntigravityStateInput & T;

export function resolveAntigravityStateLocation(
  input: AntigravityStateInput,
): AntigravityStateLocation {
  return input.state ?? { root: input.profileDirectory, appFolder: "antigravity-acp" };
}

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
    const profileRoot = await antigravityProfileRoot(loc.root);
    if (profileRoot === undefined) return undefined;
    return (await antigravityManagedPath(profileRoot, ["antigravity-acp", subdir], "directory"))
      ?.path;
  }
  const resolved = await NodeFSP.realpath(NodePath.join(loc.root, "antigravity-cli", subdir)).catch(
    () => undefined,
  );
  if (resolved === undefined) return undefined;
  const info = await NodeFSP.lstat(resolved).catch(() => undefined);
  return info?.isDirectory() ? resolved : undefined;
}

export function antigravityConversationSegments(
  location: string | AntigravityStateLocation,
  managedSegments: ReadonlyArray<string>,
  file: string,
): ReadonlyArray<string> {
  return typeof location === "string" || location.appFolder === "antigravity-acp"
    ? [...managedSegments, file]
    : [file];
}

export async function resolveAntigravityConversationRoot(
  location: string | AntigravityStateLocation,
  managedSegments: ReadonlyArray<string>,
): Promise<string | undefined> {
  if (typeof location !== "string" && location.appFolder === "antigravity-cli") {
    return antigravityStateContainer(location, "conversations");
  }
  const root = await antigravityProfileRoot(
    typeof location === "string" ? location : location.root,
  );
  if (root === undefined) return undefined;
  return (await antigravityManagedPath(root, managedSegments, "directory")) === undefined
    ? undefined
    : root;
}
