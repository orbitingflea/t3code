import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import { fileBasename } from "@t3tools/shared/path";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentProject } from "./models.ts";
import {
  deriveLogicalProjectKeyFromSettings,
  findSameRepositoryFolderProject,
  isPickableProjectMember,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";
import { isScratchProject } from "./projects.ts";
import { isProviderSnapshotPickerReady } from "./providerInstanceDisplay.ts";
import { type AtomCommand, isAtomCommandInterrupted, runAtomCommand } from "./runtime.ts";

type ProviderSettings = Pick<
  ServerConfig["settings"],
  "providerInstances" | "projectSettingsOverrides"
>;

export interface NewThreadStartConfig {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?: ProviderSettings | undefined;
  readonly managedPolicy?: ServerConfig["managedPolicy"] | undefined;
}

export interface NewThreadScratchConfig extends NewThreadStartConfig {
  readonly scratchWorkspaceRoot?: string | null | undefined;
}

const hasScratchWorkspaceRoot = (
  config: NewThreadScratchConfig | undefined,
): config is NewThreadScratchConfig & { readonly scratchWorkspaceRoot: string } =>
  typeof config?.scratchWorkspaceRoot === "string" && config.scratchWorkspaceRoot.trim().length > 0;

export interface ScratchEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly canOperate: boolean;
  readonly config: NewThreadScratchConfig | undefined;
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
  config: NewThreadStartConfig | undefined,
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

function findExistingScratchProject(
  projects: ReadonlyArray<EnvironmentProject> | undefined,
  environmentId: EnvironmentId,
  scratchWorkspaceRoot: string | null | undefined,
): EnvironmentProject | undefined {
  return projects?.find(
    (project) =>
      project.environmentId === environmentId && isScratchProject(project, scratchWorkspaceRoot),
  );
}

/** Whether an environment's No project folder has a ready provider, including per-project overrides. */
export function scratchEnvironmentHasReadyProvider(input: {
  readonly environmentId: EnvironmentId;
  readonly canStart: boolean;
  readonly config: NewThreadScratchConfig | undefined;
  readonly projects?: ReadonlyArray<EnvironmentProject> | undefined;
}): boolean | null {
  const existing = findExistingScratchProject(
    input.projects,
    input.environmentId,
    input.config?.scratchWorkspaceRoot,
  );
  if (existing !== undefined && !isPickableProjectMember(existing)) return false;
  return projectHasReadyProvider(input.canStart, input.config, existing?.id ?? null);
}

/**
 * Ordered connected, writable environments with a scratch root to try for a No project thread.
 * An eligible explicit machine wins alone; otherwise an eligible default machine with a ready
 * provider leads, followed by fallbacks in order.
 */
export function resolveScratchEnvironmentCandidates(input: {
  readonly environments: ReadonlyArray<ScratchEnvironmentInput>;
  readonly explicitEnvironmentId?: EnvironmentId | null;
  readonly defaultEnvironmentId?: EnvironmentId | null;
  readonly fallbackEnvironmentIds?: ReadonlyArray<EnvironmentId | null | undefined>;
  readonly projects?: ReadonlyArray<EnvironmentProject> | undefined;
  readonly fallbackPolicy?: "any" | "sole" | "none";
}): ReadonlyArray<EnvironmentId> {
  const byId = new Map<EnvironmentId, ScratchEnvironmentInput>();
  const ready: ScratchEnvironmentInput[] = [];
  for (const environment of input.environments) {
    byId.set(environment.environmentId, environment);
    if (
      environment.connected &&
      environment.canOperate &&
      hasScratchWorkspaceRoot(environment.config)
    ) {
      ready.push(environment);
    }
  }
  const isReady = (id: EnvironmentId | null | undefined): id is EnvironmentId => {
    if (id == null) return false;
    const entry = byId.get(id);
    return (
      entry !== undefined &&
      entry.connected &&
      entry.canOperate &&
      hasScratchWorkspaceRoot(entry.config)
    );
  };
  if (input.explicitEnvironmentId != null) {
    return isReady(input.explicitEnvironmentId) ? [input.explicitEnvironmentId] : [];
  }
  const providerState = (id: EnvironmentId) =>
    scratchEnvironmentHasReadyProvider({
      environmentId: id,
      canStart: true,
      config: byId.get(id)?.config,
      projects: input.projects,
    });
  const candidates: EnvironmentId[] = [];
  const pushUnique = (id: EnvironmentId | null | undefined, requireProvider: boolean) => {
    if (!isReady(id) || candidates.includes(id)) return;
    if (requireProvider && providerState(id) === false) return;
    candidates.push(id);
  };
  const preferred = input.defaultEnvironmentId;
  if (isReady(preferred) && providerState(preferred) === true) {
    candidates.push(preferred);
  }
  const policy = input.fallbackPolicy ?? "none";
  const addFallbacks = (requireProvider: boolean) => {
    for (const fallback of input.fallbackEnvironmentIds ?? []) {
      pushUnique(fallback, requireProvider);
    }
    if (policy === "any") {
      for (const entry of ready) pushUnique(entry.environmentId, requireProvider);
    } else if (policy === "sole") {
      const pool = requireProvider
        ? ready.filter((entry) => providerState(entry.environmentId) !== false)
        : ready;
      if (pool.length === 1) pushUnique(pool[0]?.environmentId, false);
    }
  };
  addFallbacks(true);
  if (candidates.length === 0) {
    addFallbacks(false);
  }
  return candidates;
}

/**
 * Opens a scratch project by trying `candidates` in order, falling back silently on non-interrupted
 * failure and returning the last failure if every candidate fails.
 */
export async function openScratchOnCandidates<E>(input: {
  readonly candidates: ReadonlyArray<EnvironmentId>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly openScratch: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: {} },
    EnvironmentProject,
    E
  >;
  readonly signal?: AbortSignal | undefined;
  readonly reportDefect?: boolean | undefined;
}): Promise<
  | { readonly ok: true; readonly project: EnvironmentProject }
  | {
      readonly ok: false;
      readonly result: AsyncResult.Failure<EnvironmentProject, E> | null;
    }
> {
  let lastFailure: AsyncResult.Failure<EnvironmentProject, E> | null = null;
  for (const environmentId of input.candidates) {
    if (input.signal?.aborted) return { ok: false, result: lastFailure };
    const result = await runAtomCommand(
      input.registry,
      input.openScratch,
      { environmentId, input: {} },
      {
        label: input.openScratch.label,
        reportFailure: false,
        ...(input.reportDefect !== undefined ? { reportDefect: input.reportDefect } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      },
    );
    if (result._tag === "Success") return { ok: true, project: result.value };
    lastFailure = result;
    if (isAtomCommandInterrupted(result) || input.signal?.aborted) break;
  }
  return { ok: false, result: lastFailure };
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

interface ResolveNewThreadProjectInput<TProject extends EnvironmentProject> {
  readonly explicitEnvironmentId?: EnvironmentId | null;
  readonly defaultEnvironmentId?: EnvironmentId | null;
  readonly isEnvironmentAllowed?: ((environmentId: EnvironmentId) => boolean) | undefined;
  readonly project: TProject;
  readonly projects: ReadonlyArray<TProject>;
  readonly settings: ProjectGroupingSettings;
  readonly hasReadyProvider: (project: TProject) => boolean | null;
}

/** `selectProjectWithProvider` over the checkouts `settings` group with `project`. */
export function resolveNewThreadProject<TProject extends EnvironmentProject>(
  input: Omit<ResolveNewThreadProjectInput<TProject>, "isEnvironmentAllowed"> & {
    readonly isEnvironmentAllowed?: undefined;
  },
): TProject;
export function resolveNewThreadProject<TProject extends EnvironmentProject>(
  input: ResolveNewThreadProjectInput<TProject>,
): TProject | null;
export function resolveNewThreadProject<TProject extends EnvironmentProject>(
  input: ResolveNewThreadProjectInput<TProject>,
): TProject | null {
  const { hasReadyProvider, isEnvironmentAllowed, project, projects, settings } = input;
  if (input.explicitEnvironmentId === project.environmentId) return project;
  const defaultEnvironmentId =
    input.defaultEnvironmentId != null &&
    (isEnvironmentAllowed?.(input.defaultEnvironmentId) ?? true)
      ? input.defaultEnvironmentId
      : null;
  const originalAllowed = isEnvironmentAllowed?.(project.environmentId) ?? true;
  if (defaultEnvironmentId == null && originalAllowed && hasReadyProvider(project) !== false) {
    return project;
  }
  // A scratch project has a counterpart on the default machine, though the two never share a group.
  const grouping = { groupScratchProjects: defaultEnvironmentId != null || !originalAllowed };
  const groupKey = deriveLogicalProjectKeyFromSettings(project, settings, grouping);
  const allowedMembers = projects.filter(
    (candidate) =>
      (isEnvironmentAllowed?.(candidate.environmentId) ?? true) &&
      deriveLogicalProjectKeyFromSettings(candidate, settings, grouping) === groupKey,
  );
  if (!originalAllowed) {
    const pickable = allowedMembers.filter(isPickableProjectMember);
    if (pickable.length === 0) return null;
    const preferred =
      defaultEnvironmentId != null
        ? pickable.filter((member) => member.environmentId === defaultEnvironmentId)
        : [];
    return (
      selectGroupDefaultProject(preferred.filter((member) => hasReadyProvider(member) === true)) ??
      selectGroupDefaultProject(pickable.filter((member) => hasReadyProvider(member) === true)) ??
      selectGroupDefaultProject(preferred.filter((member) => hasReadyProvider(member) !== false)) ??
      selectGroupDefaultProject(pickable.filter((member) => hasReadyProvider(member) !== false)) ??
      selectGroupDefaultProject(preferred) ??
      selectGroupDefaultProject(pickable) ??
      null
    );
  }
  return selectProjectWithProvider(project, allowedMembers, hasReadyProvider, defaultEnvironmentId);
}

/**
 * Whether an implicit start for `resolved` still needs a missing scratch folder opened on
 * `defaultEnvironmentId`. Returns false if `defaultEnvironmentId` already has a scratch project
 * (which `resolveNewThreadProject` already evaluated with its project-specific settings).
 */
export function needsDefaultScratchProject(input: {
  readonly resolved: EnvironmentProject;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly defaultEnvironmentId: EnvironmentId | null;
  readonly isEnvironmentAllowed?: ((environmentId: EnvironmentId) => boolean) | undefined;
  readonly configs: ReadonlyMap<EnvironmentId, NewThreadScratchConfig>;
  readonly canStartThreads: (environmentId: EnvironmentId) => boolean;
}): boolean {
  const { configs, defaultEnvironmentId: environmentId, isEnvironmentAllowed, resolved } = input;
  if (
    environmentId === null ||
    environmentId === resolved.environmentId ||
    isEnvironmentAllowed?.(environmentId) === false
  ) {
    return false;
  }
  const resolvedRoot = configs.get(resolved.environmentId)?.scratchWorkspaceRoot;
  if (!isScratchProject(resolved, resolvedRoot)) return false;
  const config = configs.get(environmentId);
  if (!hasScratchWorkspaceRoot(config)) return false;
  if (
    findExistingScratchProject(input.projects, environmentId, config.scratchWorkspaceRoot) !==
    undefined
  ) {
    return false;
  }
  return projectHasReadyProvider(input.canStartThreads(environmentId), config, null) === true;
}

interface OpenNewThreadProjectInput<E> {
  readonly project: EnvironmentProject;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly settings: ProjectGroupingSettings;
  readonly explicitEnvironmentId?: EnvironmentId | null;
  readonly defaultEnvironmentId: EnvironmentId | null;
  readonly isEnvironmentAllowed?: ((environmentId: EnvironmentId) => boolean) | undefined;
  readonly configs: ReadonlyMap<EnvironmentId, NewThreadScratchConfig>;
  readonly canStartThreads: (environmentId: EnvironmentId) => boolean;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly openScratch: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: {} },
    EnvironmentProject,
    E
  >;
}

/**
 * Resolves the target checkout for an implicit new thread and opens the default machine's missing
 * scratch folder when needed.
 */
export function openNewThreadProject<E>(
  input: Omit<OpenNewThreadProjectInput<E>, "isEnvironmentAllowed"> & {
    readonly isEnvironmentAllowed?: undefined;
  },
): Promise<EnvironmentProject>;
export function openNewThreadProject<E>(
  input: OpenNewThreadProjectInput<E>,
): Promise<EnvironmentProject | null>;
export async function openNewThreadProject<E>(
  input: OpenNewThreadProjectInput<E>,
): Promise<EnvironmentProject | null> {
  const { canStartThreads, configs, defaultEnvironmentId, isEnvironmentAllowed, projects } = input;
  const resolved = resolveNewThreadProject({
    explicitEnvironmentId: input.explicitEnvironmentId ?? null,
    defaultEnvironmentId,
    isEnvironmentAllowed,
    project: input.project,
    projects,
    settings: input.settings,
    hasReadyProvider: ({ environmentId, id }) =>
      projectHasReadyProvider(canStartThreads(environmentId), configs.get(environmentId), id),
  });
  if (
    input.explicitEnvironmentId === input.project.environmentId ||
    !needsDefaultScratchProject({
      resolved: resolved ?? input.project,
      projects,
      defaultEnvironmentId,
      isEnvironmentAllowed,
      configs,
      canStartThreads,
    })
  ) {
    return resolved;
  }
  const opened = await runAtomCommand(input.registry, input.openScratch, {
    environmentId: defaultEnvironmentId!,
    input: {},
  });
  return opened._tag === "Success" ? opened.value : resolved;
}

/** A workspace root's folder name on any host OS. Empty placeholder roots and drive roots have none. */
export function workspaceFolderName(workspaceRoot: string): string | null {
  return /^(?:[a-zA-Z]:)?[/\\]*$/.test(workspaceRoot) ? null : fileBasename(workspaceRoot);
}

/** Both projects have a known repository identity, and it is the same one. */
export function isSameRepository(
  left: EnvironmentProject | null,
  right: EnvironmentProject | null,
): boolean {
  return (
    left?.repositoryIdentity != null &&
    right?.repositoryIdentity != null &&
    repositoryGroupingKeyOf(left.repositoryIdentity) ===
      repositoryGroupingKeyOf(right.repositoryIdentity)
  );
}

/** Finds the counterpart of `selectedProject` on another machine without falling back to an unrelated one. */
export function findMatchingEnvironmentProject(
  projectsOnTarget: ReadonlyArray<EnvironmentProject>,
  selectedProject: EnvironmentProject | null,
): EnvironmentProject | null {
  if (selectedProject === null) return null;
  const candidates = projectsOnTarget.filter(isPickableProjectMember);
  const repositoryKey = selectedProject.repositoryIdentity
    ? repositoryGroupingKeyOf(selectedProject.repositoryIdentity)
    : null;
  const workspaceBasename = workspaceFolderName(selectedProject.workspaceRoot);
  // Use weaker signals only when identity is unknown; different known repositories never match by basename or title.
  const isKnownMismatch = (project: EnvironmentProject) => {
    const projectKey = project.repositoryIdentity
      ? repositoryGroupingKeyOf(project.repositoryIdentity)
      : null;
    return repositoryKey !== null && projectKey !== null && projectKey !== repositoryKey;
  };
  return (
    findSameRepositoryFolderProject(selectedProject, projectsOnTarget) ??
    (repositoryKey !== null
      ? candidates.find(
          (project) =>
            (project.repositoryIdentity
              ? repositoryGroupingKeyOf(project.repositoryIdentity)
              : null) === repositoryKey,
        )
      : undefined) ??
    (workspaceBasename !== null
      ? candidates.find(
          (project) =>
            !isKnownMismatch(project) &&
            workspaceFolderName(project.workspaceRoot) === workspaceBasename,
        )
      : undefined) ??
    candidates.find(
      (project) => !isKnownMismatch(project) && project.title === selectedProject.title,
    ) ??
    null
  );
}

export function resolveEnvironmentProjectMatch(
  projectsOnTarget: ReadonlyArray<EnvironmentProject>,
  selectedProject: EnvironmentProject | null,
): EnvironmentProject | null {
  const candidates = projectsOnTarget.filter(isPickableProjectMember);
  return findMatchingEnvironmentProject(candidates, selectedProject) ?? candidates[0] ?? null;
}
