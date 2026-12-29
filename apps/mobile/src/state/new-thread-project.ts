import {
  openNewThreadProject as openSharedNewThreadProject,
  projectHasReadyProvider,
  resolveNewThreadProject,
} from "@t3tools/client-runtime/state/new-thread-project";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";

import { appAtomRegistry } from "./atom-registry";
import { defaultEnvironmentIdAtom } from "./preferences";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { readMobileProjectGroupingSettings } from "./project-grouping";
import { environmentProjects, projectEnvironment } from "./projects";
import { environmentServerConfigsAtom } from "./server";
import { readEnvironmentScope } from "./session";

const canStartThreads = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(connectedEnvironmentIdsAtom).includes(environmentId) &&
  readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

/** Choose the checkout for a new thread, preserving a machine picked in the composer. */
export function readNewThreadProject(
  project: EnvironmentProject,
  explicitEnvironmentId?: EnvironmentProject["environmentId"] | null,
): EnvironmentProject {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  return resolveNewThreadProject({
    explicitEnvironmentId: explicitEnvironmentId ?? null,
    project,
    defaultEnvironmentId: appAtomRegistry.get(defaultEnvironmentIdAtom),
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    settings: readMobileProjectGroupingSettings(),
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
  const allowed = options?.allowedEnvironmentId ?? null;
  return openSharedNewThreadProject({
    project,
    projects: appAtomRegistry.get(environmentProjects.projectsAtom),
    settings: readMobileProjectGroupingSettings(),
    defaultEnvironmentId: appAtomRegistry.get(defaultEnvironmentIdAtom),
    isEnvironmentAllowed: allowed !== null ? (id) => id === allowed : undefined,
    configs: appAtomRegistry.get(environmentServerConfigsAtom),
    canStartThreads,
    registry: appAtomRegistry,
    openScratch: projectEnvironment.openScratch,
  });
}
