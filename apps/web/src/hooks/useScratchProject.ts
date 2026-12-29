import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useEnvironmentsWithScope } from "~/state/session";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  openScratchOnCandidates,
  resolveScratchEnvironmentCandidates,
} from "@t3tools/client-runtime/state/new-thread-project";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getMessages, msg } from "gt-react";
import { useContext } from "react";

import { useClientSettings } from "./useSettings";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { readProjects } from "~/state/entities";
import {
  type EnvironmentPresentation,
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { type NewThreadHandler, useNewThreadHandler } from "./useHandleNewThread";

async function reportScratchFailure(error: unknown, title?: string) {
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: title ?? m(msg("Could not start without a project")),
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

type ScratchEnvironment = Pick<EnvironmentPresentation, "connection" | "serverConfig"> & {
  readonly environmentId: EnvironmentId;
};

export function createScratchProjectActions(input: {
  readonly environments: () => Iterable<ScratchEnvironment>;
  readonly providers: (environmentId: EnvironmentId) => ReadonlyArray<ServerProvider> | undefined;
  readonly canOperate: (environmentId: EnvironmentId) => boolean;
  readonly defaultEnvironmentId: () => EnvironmentId | null;
  readonly primaryEnvironmentId: () => EnvironmentId | null;
  readonly projects?: () => ReadonlyArray<EnvironmentProject>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly handleNewThread: NewThreadHandler;
}) {
  const environmentFor = (environmentId: EnvironmentId | null) => {
    let environment: ScratchEnvironment | undefined;
    for (const entry of input.environments()) {
      if (entry.environmentId === environmentId) environment = entry;
    }
    return environment;
  };
  const scratchWorkspaceRootFor = (environmentId: EnvironmentId | null): string | null => {
    const environment = environmentFor(environmentId);
    return availableScratchWorkspaceRoot(environment?.connection.phase, environment?.serverConfig);
  };

  const scratchEnvironmentCandidates = (
    fallback: EnvironmentId | null,
    explicit?: EnvironmentId | null,
  ): ReadonlyArray<EnvironmentId> => {
    const entries = [...input.environments()].map((entry) => {
      const providers = input.providers(entry.environmentId);
      const scratchWorkspaceRoot = availableScratchWorkspaceRoot(
        entry.connection.phase,
        entry.serverConfig,
      );
      return {
        environmentId: entry.environmentId,
        connected: scratchWorkspaceRoot !== null,
        canOperate: input.canOperate(entry.environmentId),
        config:
          entry.serverConfig === null
            ? undefined
            : {
                ...entry.serverConfig,
                scratchWorkspaceRoot,
                providers: providers ?? [],
              },
      };
    });
    return resolveScratchEnvironmentCandidates({
      environments: entries,
      explicitEnvironmentId: explicit ?? null,
      defaultEnvironmentId: input.defaultEnvironmentId(),
      fallbackEnvironmentIds: [input.primaryEnvironmentId(), fallback],
      projects: (input.projects ?? readProjects)(),
      fallbackPolicy: "sole",
    });
  };

  const scratchEnvironmentId = (
    fallback: EnvironmentId | null,
    explicit?: EnvironmentId | null,
  ): EnvironmentId | null => scratchEnvironmentCandidates(fallback, explicit)[0] ?? null;

  const openScratchProject = async (
    target: EnvironmentId | ReadonlyArray<EnvironmentId>,
    failureTitle?: string,
  ): Promise<EnvironmentProject | null> => {
    const candidates = typeof target === "string" ? [target] : target;
    const outcome = await openScratchOnCandidates({
      candidates,
      registry: input.registry,
      openScratch: projectEnvironment.openScratch,
      reportDefect: true,
    });
    if (outcome.ok) return outcome.project;
    if (outcome.result !== null && !isAtomCommandInterrupted(outcome.result)) {
      await reportScratchFailure(squashAtomCommandFailure(outcome.result), failureTitle);
    }
    return null;
  };

  const startScratchThread = async (target: EnvironmentId | ReadonlyArray<EnvironmentId>) => {
    const project = await openScratchProject(target);
    if (project) {
      await input
        .handleNewThread(scopeProjectRef(project.environmentId, project.id))
        .catch((error: unknown) => reportScratchFailure(error));
    }
  };

  return {
    scratchWorkspaceRootFor,
    scratchEnvironmentCandidates,
    scratchEnvironmentId,
    openScratchProject,
    startScratchThread,
  };
}

export function useScratchProject() {
  const { environments } = useEnvironments();
  const providersByEnvironment = useEnvironmentProviders();
  const defaultEnvironmentId = useClientSettings((settings) => settings.defaultEnvironmentId);
  const writable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const registry = useContext(RegistryContext);
  const handleNewThread = useNewThreadHandler();
  return createScratchProjectActions({
    environments: () => environments,
    providers: (id) => providersByEnvironment.get(id),
    canOperate: (id) => writable.has(id),
    defaultEnvironmentId: () => defaultEnvironmentId,
    primaryEnvironmentId: () => primaryEnvironmentId,
    registry,
    handleNewThread,
  });
}
