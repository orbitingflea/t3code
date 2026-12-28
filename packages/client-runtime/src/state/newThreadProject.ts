import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentProject } from "./models.ts";
import {
  deriveLogicalProjectKeyFromSettings,
  isPickableProjectMember,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";
import { isScratchProject } from "./projects.ts";
import { isProviderSnapshotPickerReady } from "./providerInstanceDisplay.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";

type ProviderSettings = Pick<
  ServerConfig["settings"],
  "providerInstances" | "projectSettingsOverrides"
>;

interface StartConfig {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?: ProviderSettings | undefined;
  readonly managedPolicy?: ServerConfig["managedPolicy"] | undefined;
}

/**
 * A provider whose first check has not finished. Placeholders report it as not installed, or, for
 * one bundled with the server, without a version.
 */
const isAwaitingFirstCheck = ({ installed, status, version }: ServerProvider) =>
  status === "disabled" || (status === "warning" && (!installed || version === null));

/**
 * Whether the project's machine has a provider that can start a thread. Null while that is
 * unknown: the machine is not connected, or a provider's first check is still pending.
 */
export function projectHasReadyProvider(
  connected: boolean,
  config: StartConfig | undefined,
  projectId: ProjectId | null,
): boolean | null {
  if (!connected || config === undefined) return null;
  const { managedPolicy, providers, settings } = config;
  const usable = providers.filter(
    (provider) =>
      (!isProviderDriverKind(provider.driver) ||
        isManagedDriverAllowed(managedPolicy, provider.driver)) &&
      (settings
        ? resolveReportedProviderEnabled(settings, projectId, provider)
        : provider.enabled) &&
      provider.availability !== "unavailable" &&
      provider.auth.status !== "unauthenticated",
  );
  if (usable.some(isProviderSnapshotPickerReady)) return true;
  return usable.some(isAwaitingFirstCheck) ? null : false;
}

/**
 * Prefer a ready checkout on the configured machine for implicit starts only.
 * Otherwise keep the original checkout until its providers are known to be unavailable.
 */
export function selectProjectWithProvider<TProject extends EnvironmentProject>(
  project: TProject,
  members: ReadonlyArray<TProject>,
  hasReadyProvider: (project: TProject) => boolean | null,
  defaultEnvironmentId?: EnvironmentId | null,
): TProject {
  if (defaultEnvironmentId != null && defaultEnvironmentId !== project.environmentId) {
    const preferred = selectGroupDefaultProject(
      members.filter(
        (member) =>
          member.environmentId === defaultEnvironmentId &&
          isPickableProjectMember(member) &&
          hasReadyProvider(member) === true,
      ),
    );
    if (preferred) return preferred;
  }
  if (hasReadyProvider(project) !== false) return project;
  return (
    selectGroupDefaultProject(
      members.filter(
        (member) =>
          member.environmentId !== project.environmentId &&
          isPickableProjectMember(member) &&
          hasReadyProvider(member) === true,
      ),
    ) ?? project
  );
}

/** A projectless start needs a writable machine with a project or a scratch workspace. */
export function selectNewChatEnvironment(
  connected: readonly EnvironmentId[],
  preferred: EnvironmentId | null,
  canStart: (id: EnvironmentId) => boolean,
): EnvironmentId | null {
  if (preferred !== null && connected.includes(preferred)) {
    if (canStart(preferred)) return preferred;
    return connected.find(canStart) ?? connected[0] ?? null;
  }
  return connected[0] ?? null;
}

/** `selectProjectWithProvider` over the checkouts `settings` group with `project`. */
export function resolveNewThreadProject<TProject extends EnvironmentProject>(input: {
  readonly explicitEnvironmentId?: EnvironmentId | null;
  readonly defaultEnvironmentId?: EnvironmentId | null;
  readonly project: TProject;
  readonly projects: ReadonlyArray<TProject>;
  readonly settings: ProjectGroupingSettings;
  readonly hasReadyProvider: (project: TProject) => boolean | null;
}): TProject {
  const { hasReadyProvider, project, projects, settings } = input;
  if (input.explicitEnvironmentId === project.environmentId) return project;
  if (input.defaultEnvironmentId == null && hasReadyProvider(project) !== false) return project;
  // A scratch project has a counterpart on the default machine, though the two never share a group.
  const grouping = { groupScratchProjects: input.defaultEnvironmentId != null };
  const groupKey = deriveLogicalProjectKeyFromSettings(project, settings, grouping);
  return selectProjectWithProvider(
    project,
    projects.filter(
      (candidate) =>
        deriveLogicalProjectKeyFromSettings(candidate, settings, grouping) === groupKey,
    ),
    hasReadyProvider,
    input.defaultEnvironmentId,
  );
}

/**
 * The checkout an implicit start opens, given the `resolved` one. A machine has no scratch project
 * until its first thread without a project, so this opens the one the default machine still lacks.
 */
export async function ensureNewThreadProject<E>(input: {
  readonly resolved: EnvironmentProject;
  readonly defaultEnvironmentId: EnvironmentId | null;
  readonly configs: ReadonlyMap<
    EnvironmentId,
    StartConfig & Pick<ServerConfig, "scratchWorkspaceRoot">
  >;
  readonly canStartThreads: (environmentId: EnvironmentId) => boolean;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly openScratch: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: {} },
    EnvironmentProject,
    E
  >;
}): Promise<EnvironmentProject> {
  const { configs, defaultEnvironmentId: environmentId, resolved } = input;
  if (environmentId === null || environmentId === resolved.environmentId) return resolved;
  const resolvedRoot = configs.get(resolved.environmentId)?.scratchWorkspaceRoot;
  if (!isScratchProject(resolved, resolvedRoot)) return resolved;
  const config = configs.get(environmentId);
  if (
    config?.scratchWorkspaceRoot == null ||
    projectHasReadyProvider(input.canStartThreads(environmentId), config, null) !== true
  ) {
    return resolved;
  }
  const opened = await runAtomCommand(input.registry, input.openScratch, {
    environmentId,
    input: {},
  });
  return opened._tag === "Success" ? opened.value : resolved;
}
