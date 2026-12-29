import * as Atom from "effect/reactivity/Atom";
import {
  needsDefaultScratchProject,
  openNewThreadProject as openSharedNewThreadProject,
  projectHasReadyProvider,
  resolveNewThreadProject,
  resolveScratchEnvironmentCandidates,
  scratchEnvironmentHasReadyProvider,
  selectNewChatEnvironment,
} from "@t3tools/client-runtime/state/new-thread-project";
import { isPickableProjectMember } from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { environmentCatalog } from "./environments.ts";
import { preferencesAtom, readPreferences } from "./preferences.ts";
import { projectEnvironment } from "./projects.ts";
import { appAtomRegistry } from "./registry.ts";
import {
  connectedEnvironmentIdsAtom,
  environmentOperateScopesAtom,
  environmentServerConfigsAtom,
} from "./threadList.ts";
import { environmentProjects, environmentThreadShells } from "./threads.ts";

const canStartThreads = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(connectedEnvironmentIdsAtom).includes(environmentId) &&
  appAtomRegistry.get(environmentOperateScopesAtom).get(environmentId)?.canOperate === true;

/** Choose the checkout for a new thread, preserving a machine picked in the composer. */
export function readNewThreadProject(
  project: EnvironmentProject,
  explicitEnvironmentId?: EnvironmentProject["environmentId"] | null,
): EnvironmentProject {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const preferences = readPreferences();
  return resolveNewThreadProject({
    explicitEnvironmentId: explicitEnvironmentId ?? null,
    defaultEnvironmentId: preferences.defaultEnvironmentId,
    project,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    settings: {
      sidebarProjectGroupingMode: preferences.projectGroupingMode,
      sidebarProjectGroupingOverrides: {},
    },
    hasReadyProvider: ({ environmentId, id }) =>
      projectHasReadyProvider(canStartThreads(environmentId), configs.get(environmentId), id),
  });
}

/** The checkout for a thread started without picking a machine. */
export function openNewThreadProject(project: EnvironmentProject): Promise<EnvironmentProject>;
export function openNewThreadProject(
  project: EnvironmentProject,
  options: { readonly allowedEnvironmentId?: EnvironmentId | null } | undefined,
): Promise<EnvironmentProject | null>;
export function openNewThreadProject(
  project: EnvironmentProject,
  options?: { readonly allowedEnvironmentId?: EnvironmentId | null },
): Promise<EnvironmentProject | null> {
  const preferences = readPreferences();
  const allowed = options?.allowedEnvironmentId ?? null;
  return openSharedNewThreadProject({
    project,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    settings: {
      sidebarProjectGroupingMode: preferences.projectGroupingMode,
      sidebarProjectGroupingOverrides: {},
    },
    defaultEnvironmentId: preferences.defaultEnvironmentId,
    isEnvironmentAllowed: allowed !== null ? (id) => id === allowed : undefined,
    configs: appAtomRegistry.get(environmentServerConfigsAtom),
    canStartThreads,
    registry: appAtomRegistry,
    openScratch: projectEnvironment.openScratch,
  });
}

/**
 * The project a draft without one opens on, from its environment's `projects`: the one with the
 * latest thread, else the first listed. Without `useLastProject`, only a sole project.
 */
export function newChatFallbackProject(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly useLastProject: boolean;
}): EnvironmentProject | null {
  const { environmentId, projects, threads, useLastProject } = input;
  if (environmentId === null) return null;
  if (!useLastProject) return projects.length === 1 ? (projects[0] ?? null) : null;
  const latest = threads
    .filter((thread) => thread.environmentId === environmentId && thread.archivedAt === null)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  return projects.find((project) => project.id === latest?.projectId) ?? projects[0] ?? null;
}

interface NewChatSeed {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: EnvironmentProject["id"] | null;
}

export interface ResolvedNewChatSeed extends NewChatSeed {
  readonly pendingScratchProject: EnvironmentProject | null;
}

export const newChatEnvironmentAtom = Atom.make((get) => {
  const connected = get(connectedEnvironmentIdsAtom);
  const ids = [...get(environmentCatalog.catalogValueAtom).entries.keys()].filter((id) =>
    connected.includes(id),
  );
  const preferred = get(preferencesAtom).defaultEnvironmentId;
  const configs = get(environmentServerConfigsAtom);
  const projects = get(environmentProjects.projectsAtom);
  return selectNewChatEnvironment(ids, preferred, (id) => {
    if (!get(environmentOperateScopesAtom).get(id)?.canOperate) return false;
    const config = configs.get(id);
    return (
      (config?.scratchWorkspaceRoot != null &&
        scratchEnvironmentHasReadyProvider({
          environmentId: id,
          canStart: true,
          config,
          projects,
        }) === true) ||
      projects.some(
        (project) =>
          project.environmentId === id &&
          project.archivedAt == null &&
          !isScratchProject(project, config?.scratchWorkspaceRoot),
      )
    );
  });
});

export const scratchEnvironmentSnapshotAtom = Atom.make((get) => {
  const connected = get(connectedEnvironmentIdsAtom);
  const operateScopes = get(environmentOperateScopesAtom);
  const configs = get(environmentServerConfigsAtom);
  const projects = get(environmentProjects.projectsAtom);
  const defaultEnvironmentId = get(preferencesAtom).defaultEnvironmentId;
  const ids = [...get(environmentCatalog.catalogValueAtom).entries.keys()];
  return {
    environments: ids.map((environmentId) => ({
      environmentId,
      connected: connected.includes(environmentId),
      canOperate: operateScopes.get(environmentId)?.canOperate === true,
      config: configs.get(environmentId),
    })),
    defaultEnvironmentId,
    projects,
  };
});

export function selectNitroScratchCandidates(
  snapshot: Atom.Type<typeof scratchEnvironmentSnapshotAtom>,
  input: {
    readonly explicitEnvironmentId?: EnvironmentId | null;
    readonly fallbackEnvironmentIds?: ReadonlyArray<EnvironmentId | null | undefined>;
    readonly fallbackPolicy?: "any" | "sole" | "none";
  },
): ReadonlyArray<EnvironmentId> {
  return resolveScratchEnvironmentCandidates({
    environments: snapshot.environments,
    explicitEnvironmentId: input.explicitEnvironmentId ?? null,
    defaultEnvironmentId: snapshot.defaultEnvironmentId,
    fallbackEnvironmentIds: input.fallbackEnvironmentIds,
    projects: snapshot.projects,
    fallbackPolicy: input.fallbackPolicy,
  });
}

/** Ordered ready environments to try when opening a No project folder on Nitro. */
export function readScratchEnvironmentCandidates(input: {
  readonly explicitEnvironmentId?: EnvironmentId | null;
  readonly fallbackEnvironmentIds?: ReadonlyArray<EnvironmentId | null | undefined>;
  readonly fallbackPolicy?: "any" | "sole" | "none";
}): ReadonlyArray<EnvironmentId> {
  return selectNitroScratchCandidates(appAtomRegistry.get(scratchEnvironmentSnapshotAtom), input);
}

/** Resolve the seed against the same initial environment as the project picker. */
export function resolveNewChatSeed(seed: NewChatSeed): ResolvedNewChatSeed {
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const environmentId = seed.environmentId ?? appAtomRegistry.get(newChatEnvironmentAtom);
  const scratchRoot =
    environmentId === null ? undefined : configs.get(environmentId)?.scratchWorkspaceRoot;
  const seededProject = projects.find(
    (entry) => entry.environmentId === seed.environmentId && entry.id === seed.projectId,
  );
  const project =
    (seededProject !== undefined && isPickableProjectMember(seededProject)
      ? seededProject
      : undefined) ??
    newChatFallbackProject({
      environmentId,
      projects: projects.filter(
        (entry) =>
          entry.environmentId === environmentId &&
          isPickableProjectMember(entry) &&
          !isScratchProject(entry, scratchRoot),
      ),
      threads: appAtomRegistry.get(environmentThreadShells.navigationThreadShellsAtom),
      useLastProject: readPreferences().useLastProjectForNewThreads,
    });
  if (project === null) {
    return seededProject !== undefined
      ? { environmentId: seed.environmentId, projectId: null, pendingScratchProject: null }
      : { ...seed, pendingScratchProject: null };
  }
  const target = readNewThreadProject(project);
  const pendingScratchProject = needsDefaultScratchProject({
    resolved: target,
    projects,
    defaultEnvironmentId: readPreferences().defaultEnvironmentId,
    configs,
    canStartThreads,
  })
    ? target
    : null;
  return { environmentId: target.environmentId, projectId: target.id, pendingScratchProject };
}
