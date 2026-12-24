import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import {
  ExternalLinkIcon,
  FileTextIcon,
  PlusIcon,
  TerminalSquare,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useState, type FormEvent, type KeyboardEvent } from "react";

import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../../components/chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS,
  THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS,
} from "../../components/chat/threadDetailsPanelStyles";
import { useProjectFileQuery } from "../../components/files/projectFilesQueryState";
import { dockFloatingPreviewInPanel } from "../../components/preview/agentOpenedPreviews";
import { useThreadTerminalActions } from "../../components/terminal/useThreadTerminalActions";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { useWorkspaceMutationRefresh } from "../../hooks/useWorkspaceMutationRefresh";
import { focusTerminal } from "../../lib/terminalFocus";
import { cn } from "../../lib/utils";
import {
  rightPanelHostRef,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { FORK_SURFACES } from "../dashboard/dashboardSurface";
import { useTreeChatOfferedFor } from "../treeChat/treeChatCapabilityRead";
import { useBoardOfferedFor } from "../whiteboard/role";
import {
  PROJECT_LINKS_FILE_PATH,
  appendProjectQuickOpenLink,
  parseProjectLinksFile,
  removeProjectQuickOpenLink,
  serializeProjectLinksFile,
  type ProjectQuickOpenLink,
} from "./projectLinks.logic";
import { useProjectLinksCopy } from "./projectLinksCopy";
import {
  findExistingTerminalSurface,
  resolveQuickOpenTargets,
  type QuickOpenTarget,
} from "./quickOpen.logic";

const SHORTCUT_PRESENTATION = {
  whiteboard: { label: FORK_SURFACES.whiteboard.label, icon: FORK_SURFACES.whiteboard.icon },
  taskboard: { label: FORK_SURFACES.taskboard.label, icon: FORK_SURFACES.taskboard.icon },
  "tree-chat": { label: FORK_SURFACES["tree-chat"].label, icon: FORK_SURFACES["tree-chat"].icon },
  terminal: { label: "Terminal", icon: TerminalSquare },
} as const satisfies Record<QuickOpenTarget, { readonly label: string; readonly icon: unknown }>;

export function ThreadDetailsQuickOpen(props: {
  readonly threadRef: ScopedThreadRef;
  readonly hasProject: boolean;
  readonly cwd?: string | null;
  readonly workspaceMutationId?: string | null;
}) {
  const { threadRef, hasProject } = props;
  const cwd = props.cwd ?? null;
  const workspaceMutationId = props.workspaceMutationId ?? null;
  const copy = useProjectLinksCopy();

  const whiteboardOffered = useBoardOfferedFor(threadRef);
  const treeChatOffered = useTreeChatOfferedFor(threadRef);
  const canOperateTerminal = useEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);
  const canReadFiles = useEnvironmentScope(threadRef.environmentId, AuthFilesystemReadScope);
  const canWriteFiles = useEnvironmentScope(threadRef.environmentId, AuthFilesystemWriteScope);
  const hasExistingTerminal = useRightPanelStore(
    (state) =>
      findExistingTerminalSurface(
        selectThreadRightPanelState(state.byThreadKey, rightPanelHostRef(threadRef)),
      ) !== null,
  );
  const terminalActions = useThreadTerminalActions(threadRef);
  const writeProjectFile = useAtomCommand(projectEnvironment.writeFile, {
    reportFailure: false,
  });

  const linksEnabled = cwd !== null && canReadFiles;
  const linksQuery = useProjectFileQuery(
    threadRef.environmentId,
    cwd ?? "",
    PROJECT_LINKS_FILE_PATH,
    linksEnabled,
  );
  useWorkspaceMutationRefresh({
    enabled: linksEnabled,
    mutationId: workspaceMutationId,
    refresh: linksQuery.refresh,
    resourceKey: `file:${threadRef.environmentId}:${cwd ?? ""}:${PROJECT_LINKS_FILE_PATH}`,
  });

  const linksTargetKey = linksEnabled && cwd !== null ? `${threadRef.environmentId}:${cwd}` : null;

  const refreshLinksIfReady = useEffectEvent((_targetKey: string) => {
    if (document.visibilityState !== "visible") return;
    if (linksQuery.isPending) return;
    linksQuery.refresh();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- external DOM focus/visibility events and popover reopen reload .t3/links.json edited outside a thread turn
  useEffect(() => {
    if (linksTargetKey === null) return;
    const onExternalReturn = () => refreshLinksIfReady(linksTargetKey);
    onExternalReturn();
    window.addEventListener("focus", onExternalReturn);
    document.addEventListener("visibilitychange", onExternalReturn);
    return () => {
      window.removeEventListener("focus", onExternalReturn);
      document.removeEventListener("visibilitychange", onExternalReturn);
    };
  }, [linksTargetKey]);

  const parsedFile = linksQuery.isNotFile
    ? {
        status: "empty" as const,
        links: [] as ReadonlyArray<ProjectQuickOpenLink>,
        extraFields: null,
      }
    : linksQuery.data?.truncated
      ? {
          status: "invalid" as const,
          links: [] as ReadonlyArray<ProjectQuickOpenLink>,
          extraFields: null,
        }
      : parseProjectLinksFile(linksQuery.data?.contents ?? null, { cwd });
  const pinnedLinks = linksEnabled ? parsedFile.links : [];
  const initialReadPending =
    linksEnabled && linksQuery.isPending && linksQuery.data === null && linksQuery.error === null;
  const canManageLinks = linksEnabled && canWriteFiles && !initialReadPending;

  const [addingForCwd, setAddingForCwd] = useState<string | null>(null);
  const [targetInput, setTargetInput] = useState("");
  const [labelInput, setLabelInput] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saveErrorState, setSaveErrorState] = useState<{
    readonly cwd: string;
    readonly message: string;
  } | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const isAdding = canManageLinks && parsedFile.status !== "invalid" && addingForCwd === cwd;
  const saveError =
    saveErrorState !== null && saveErrorState.cwd === cwd ? saveErrorState.message : null;

  const targets = resolveQuickOpenTargets({
    whiteboardOffered,
    treeChatOffered,
    terminalAvailable: hasExistingTerminal || (hasProject && canOperateTerminal),
  });

  if (targets.length === 0 && pinnedLinks.length === 0 && !canManageLinks) return null;

  const dismissPopover = () => {
    useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", false);
  };

  const openOrFocusSingleton = (kind: "whiteboard" | "taskboard" | "tree-chat") => {
    const store = useRightPanelStore.getState();
    store.open(threadRef, kind);
    dockFloatingPreviewInPanel(rightPanelHostRef(threadRef));
    store.setThreadPanelOpen(threadRef, "popover", false);
  };

  const openProjectFile = (targetPath: string) => {
    const store = useRightPanelStore.getState();
    const resolvedPath =
      cwd !== null ? (workspaceRelativeFilePath(targetPath, cwd) ?? targetPath) : targetPath;
    store.openFile(threadRef, resolvedPath);
    dockFloatingPreviewInPanel(rightPanelHostRef(threadRef));
    store.setThreadPanelOpen(threadRef, "popover", false);
  };

  const openOrFocusTerminal = () => {
    const store = useRightPanelStore.getState();
    const hostRef = rightPanelHostRef(threadRef);
    const existing = findExistingTerminalSurface(
      selectThreadRightPanelState(store.byThreadKey, hostRef),
    );
    if (existing !== null) {
      store.activateSurface(threadRef, existing.id);
      dockFloatingPreviewInPanel(hostRef);
      focusTerminal(hostRef, existing.activeTerminalId);
      store.setThreadPanelOpen(threadRef, "popover", false);
      return;
    }
    const launched = terminalActions.launchTerminal({
      place: (terminalId) => store.openTerminal(threadRef, terminalId),
    });
    if (!launched) return;
    dockFloatingPreviewInPanel(hostRef);
    focusTerminal(hostRef, launched.terminalId);
    store.setThreadPanelOpen(threadRef, "popover", false);
    void launched.result;
  };

  const handleSelect = (target: QuickOpenTarget) => {
    if (target === "terminal") {
      openOrFocusTerminal();
      return;
    }
    openOrFocusSingleton(target);
  };

  const closeAddForm = () => {
    setAddingForCwd(null);
    setTargetInput("");
    setLabelInput("");
    setFormError(null);
  };

  const persistLinks = async (
    nextLinks: ReadonlyArray<ProjectQuickOpenLink>,
    onSuccess?: () => void,
  ) => {
    if (cwd === null || !readEnvironmentScope(threadRef.environmentId, AuthFilesystemWriteScope)) {
      return;
    }
    setIsSaving(true);
    setSaveErrorState(null);
    const contents = serializeProjectLinksFile(nextLinks, parsedFile.extraFields);
    const result = await writeProjectFile({
      environmentId: threadRef.environmentId,
      input: {
        cwd,
        relativePath: PROJECT_LINKS_FILE_PATH,
        contents,
      },
    });
    setIsSaving(false);
    if (result._tag === "Success") {
      onSuccess?.();
      linksQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      setSaveErrorState({ cwd, message: copy.saveFailed });
    }
  };

  const handleAddSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSaving || parsedFile.status === "invalid") return;
    const next = appendProjectQuickOpenLink(
      pinnedLinks,
      {
        target: targetInput,
        label: labelInput,
      },
      { cwd },
    );
    if (!next.ok) {
      setFormError(copy.validationError(next.reason));
      return;
    }
    setFormError(null);
    void persistLinks(next.links, closeAddForm);
  };

  const handleRemoveLink = (target: string) => {
    if (isSaving || parsedFile.status === "invalid") return;
    const nextLinks = removeProjectQuickOpenLink(pinnedLinks, target);
    void persistLinks(nextLinks);
  };

  const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeAddForm();
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-quick-open-heading"
      title="Quick open"
      showHeading={false}
    >
      <div className="flex flex-col">
        {targets.map((target) => {
          const item = SHORTCUT_PRESENTATION[target];
          const Icon = item.icon;
          return (
            <ThreadDetailsControl
              key={target}
              size="xs"
              variant="ghost"
              part="row"
              panel
              onClick={() => handleSelect(target)}
            >
              <Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
              <span className={cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>{item.label}</span>
            </ThreadDetailsControl>
          );
        })}

        {pinnedLinks.length > 0 ? (
          <div className="my-1 border-t border-border/50" aria-hidden="true" />
        ) : null}

        {pinnedLinks.map((link) => {
          const isFile = link.kind === "file";
          const Icon = isFile ? FileTextIcon : ExternalLinkIcon;
          const linkControl = isFile ? (
            <ThreadDetailsControl
              size="xs"
              variant="ghost"
              part={canManageLinks ? "primary" : "row"}
              panel
              title={link.target}
              onClick={() => openProjectFile(link.target)}
            >
              <Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
              <span className={cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>{link.label}</span>
            </ThreadDetailsControl>
          ) : (
            <ThreadDetailsControl
              size="xs"
              variant="ghost"
              part={canManageLinks ? "primary" : "row"}
              panel
              title={link.target}
              render={<a href={link.target} target="_blank" rel="noopener noreferrer" />}
              onClick={dismissPopover}
            >
              <Icon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
              <span className={cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>{link.label}</span>
            </ThreadDetailsControl>
          );

          if (!canManageLinks) {
            return <div key={link.target}>{linkControl}</div>;
          }

          return (
            <div key={link.target} className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
              {linkControl}
              <span aria-hidden="true" className={THREAD_DETAILS_PANEL_SPLIT_SEPARATOR_CLASS} />
              <ThreadDetailsControl
                size="xs"
                variant="ghost"
                part="secondary"
                panel
                disabled={isSaving}
                aria-label={copy.removeLinkAria(link.label)}
                title={copy.removeLinkAria(link.label)}
                onClick={() => handleRemoveLink(link.target)}
              >
                <XIcon
                  className="size-3.5 text-muted-foreground opacity-0 transition-opacity group-hover/details-split:opacity-100 group-focus-within/details-split:opacity-100 pointer-coarse:opacity-100"
                  aria-hidden
                />
              </ThreadDetailsControl>
            </div>
          );
        })}

        {linksEnabled && parsedFile.status === "invalid" ? (
          <ThreadDetailsControl
            size="xs"
            variant="ghost"
            part="row"
            panel
            tone="muted"
            title={PROJECT_LINKS_FILE_PATH}
            onClick={() => openProjectFile(PROJECT_LINKS_FILE_PATH)}
          >
            <TriangleAlertIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            <span className={cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
              {copy.invalidFile}
            </span>
          </ThreadDetailsControl>
        ) : null}

        {canManageLinks && parsedFile.status !== "invalid" && !isAdding ? (
          <ThreadDetailsControl
            size="xs"
            variant="ghost"
            part="row"
            panel
            tone="muted"
            onClick={() => {
              setAddingForCwd(cwd);
              setFormError(null);
              setSaveErrorState(null);
            }}
          >
            <PlusIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
            <span className={cn("truncate", THREAD_DETAILS_PANEL_LABEL_CLASS)}>{copy.addLink}</span>
          </ThreadDetailsControl>
        ) : null}

        {isAdding ? (
          <form
            className="mt-1 flex flex-col gap-1.5 rounded-lg border border-border/65 bg-background/60 p-2"
            onSubmit={handleAddSubmit}
            onKeyDown={handleFormKeyDown}
          >
            <Input
              size="compact"
              value={targetInput}
              onChange={(event) => {
                setTargetInput(event.target.value);
                if (formError !== null) setFormError(null);
              }}
              placeholder={copy.targetPlaceholder}
              aria-label={copy.targetLabel}
              autoFocus
              disabled={isSaving}
            />
            <Input
              size="compact"
              value={labelInput}
              onChange={(event) => setLabelInput(event.target.value)}
              placeholder={copy.namePlaceholder}
              aria-label={copy.nameLabel}
              disabled={isSaving}
            />
            {formError !== null || saveError !== null ? (
              <p role="alert" className="px-0.5 text-2xs text-destructive">
                {formError ?? saveError}
              </p>
            ) : null}
            <div className="flex items-center justify-end gap-1">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={isSaving}
                onClick={closeAddForm}
              >
                {copy.cancel}
              </Button>
              <Button type="submit" size="xs" disabled={isSaving}>
                {isSaving ? copy.saving : copy.save}
              </Button>
            </div>
          </form>
        ) : null}

        {!isAdding && saveError !== null ? (
          <p role="alert" className="px-2.5 pt-1 text-2xs text-destructive">
            {saveError}
          </p>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
