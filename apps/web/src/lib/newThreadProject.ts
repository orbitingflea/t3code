import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  openNewThreadProject,
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";

import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readProjects } from "../state/entities";
import { environmentSummaries } from "../state/presentation";
import { projectEnvironment } from "../state/projects";
import { environmentServerConfigsAtom } from "../state/server";
import { readEnvironmentScope } from "../state/session";

const canStartThreads = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom).includes(environmentId) &&
  readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

/** Choose the checkout for a new thread, preserving a machine picked in the composer. */
export function readNewThreadProject(
  project: EnvironmentProject,
  explicitEnvironmentId?: EnvironmentProject["environmentId"] | null,
): EnvironmentProject {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  const preferences = getClientSettings();
  return resolveNewThreadProject({
    explicitEnvironmentId: explicitEnvironmentId ?? null,
    defaultEnvironmentId: preferences.defaultEnvironmentId,
    project,
    projects: readProjects(),
    settings: selectProjectGroupingSettings(preferences),
    hasReadyProvider: ({ environmentId, id }) =>
      projectHasReadyProvider(canStartThreads(environmentId), configs.get(environmentId), id),
  });
}

/** The checkout for a thread started without picking a machine. */
export function openNewThreadProjectRef(projectRef: ScopedProjectRef): Promise<ScopedProjectRef>;
export function openNewThreadProjectRef(
  projectRef: ScopedProjectRef,
  options: { readonly excludedEnvironmentIds?: ReadonlySet<EnvironmentId> },
): Promise<ScopedProjectRef | null>;
export async function openNewThreadProjectRef(
  projectRef: ScopedProjectRef,
  options?: { readonly excludedEnvironmentIds?: ReadonlySet<EnvironmentId> },
): Promise<ScopedProjectRef | null> {
  const excluded = options?.excludedEnvironmentIds;
  const project = readProject(projectRef);
  if (project === null) {
    return excluded?.has(projectRef.environmentId) ? null : projectRef;
  }
  const preferences = getClientSettings();
  const target = await openNewThreadProject({
    project,
    projects: readProjects(),
    settings: selectProjectGroupingSettings(preferences),
    defaultEnvironmentId: preferences.defaultEnvironmentId,
    isEnvironmentAllowed:
      excluded && excluded.size > 0 ? (environmentId) => !excluded.has(environmentId) : undefined,
    configs: appAtomRegistry.get(environmentServerConfigsAtom),
    canStartThreads,
    registry: appAtomRegistry,
    openScratch: projectEnvironment.openScratch,
  });
  if (target === null) return null;
  return target === project ? projectRef : scopeProjectRef(target.environmentId, target.id);
}
