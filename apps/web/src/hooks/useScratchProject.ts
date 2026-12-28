import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { useEnvironmentsWithScope } from "~/state/session";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { projectHasReadyProvider } from "@t3tools/client-runtime/state/new-thread-project";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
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
  const hasUsableProvider = (environmentId: EnvironmentId) => {
    const providers = input.providers(environmentId);
    const config = providers && { ...environmentFor(environmentId)?.serverConfig, providers };
    return projectHasReadyProvider(true, config, null) !== false;
  };
  const scratchWorkspaceRootFor = (environmentId: EnvironmentId | null): string | null => {
    const environment = environmentFor(environmentId);
    return availableScratchWorkspaceRoot(environment?.connection.phase, environment?.serverConfig);
  };

  const canStartScratch = (id: EnvironmentId) =>
    scratchWorkspaceRootFor(id) !== null && input.canOperate(id);
  const scratchEnvironmentId = (
    fallback: EnvironmentId | null,
    explicit?: EnvironmentId | null,
  ): EnvironmentId | null => {
    if (explicit != null && canStartScratch(explicit)) return explicit;
    const preferred = input.defaultEnvironmentId();
    if (preferred !== null && canStartScratch(preferred) && hasUsableProvider(preferred)) {
      return preferred;
    }
    const primary = input.primaryEnvironmentId();
    if (primary !== null && canStartScratch(primary)) return primary;
    if (fallback !== null && canStartScratch(fallback)) return fallback;
    const offering = [...input.environments()].filter((entry) =>
      canStartScratch(entry.environmentId),
    );
    return offering.length === 1 ? (offering[0]?.environmentId ?? null) : null;
  };

  const openScratchProject = async (
    environmentId: EnvironmentId,
    failureTitle?: string,
  ): Promise<EnvironmentProject | null> => {
    const command = projectEnvironment.openScratch;
    const result = await runAtomCommand(
      input.registry,
      command,
      { environmentId, input: {} },
      { label: command.label, reportFailure: false, reportDefect: true },
    );
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      await reportScratchFailure(squashAtomCommandFailure(result), failureTitle);
    }
    return null;
  };

  const startScratchThread = async (environmentId: EnvironmentId) => {
    const project = await openScratchProject(environmentId);
    if (project) {
      await input
        .handleNewThread(scopeProjectRef(project.environmentId, project.id))
        .catch((error: unknown) => reportScratchFailure(error));
    }
  };

  return { scratchWorkspaceRootFor, scratchEnvironmentId, openScratchProject, startScratchThread };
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
